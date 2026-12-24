package bruma

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
)

// 只有查无此项才返回空串，拒绝访问不能当作没配置。
type SecretStore interface {
	Get(account string) (string, error)
	Set(account, value string) error
}

// macOS 版本由 keychain_darwin.go 提供，测试用内存实现。
var LoginKeychain SecretStore

type ModelConfig struct {
	Store   SecretStore
	EnvFile string
	Lookup  func(string) string
}

func readEnvFile(path string) (map[string]string, error) {
	values := map[string]string{}
	if path == "" {
		return values, nil
	}
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return values, nil
	}
	if err != nil {
		return nil, err
	}
	for _, line := range strings.Split(string(data), "\n") {
		name, value, ok := strings.Cut(line, "=")
		if !ok || strings.HasPrefix(strings.TrimSpace(line), "#") {
			continue
		}
		value = strings.TrimSpace(value)
		if len(value) >= 2 && (value[0] == '\'' || value[0] == '"') && value[0] == value[len(value)-1] {
			value = value[1 : len(value)-1]
		}
		values[strings.TrimSpace(name)] = value
	}
	return values, nil
}

func validAccount(account string) bool {
	if account == "" || !(account[0] == '_' || account[0] >= 'A' && account[0] <= 'Z' || account[0] >= 'a' && account[0] <= 'z') {
		return false
	}
	for _, char := range account[1:] {
		if char != '_' && (char < 'A' || char > 'Z') && (char < 'a' || char > 'z') && (char < '0' || char > '9') {
			return false
		}
	}
	return true
}

func modelAccounts(mode string, models []EvaluationModel) map[string]bool {
	accounts := map[string]bool{}
	if mode == "hub" {
		accounts["JEV_API_KEY"] = true
	}
	if len(models) > 0 && validAccount(models[0].Env) {
		accounts[models[0].Env] = true
	}
	return accounts
}

// 只取模型需要的项，不把整份旧文件或进程环境传出去。
func (m ModelConfig) values(mode string, models []EvaluationModel) (map[string]string, error) {
	var legacy map[string]string
	if mode == "hub" {
		var err error
		legacy, err = readEnvFile(m.EnvFile)
		if err != nil {
			return nil, err
		}
	}
	fallback := func(name string) string {
		if m.Lookup != nil {
			if value := m.Lookup(name); value != "" {
				return value
			}
		}
		return legacy[name]
	}
	values := map[string]string{"JEV_BASE_URL": fallback("JEV_BASE_URL")}
	if mode == "hub" {
		values["CRITIC_MODEL"] = fallback("CRITIC_MODEL")
		values["CRITIC_FALLBACK"] = fallback("CRITIC_FALLBACK")
	}
	for account := range modelAccounts(mode, models) {
		var value string
		if m.Store != nil {
			keychainValue, err := m.Store.Get(account)
			if err != nil {
				return nil, fmt.Errorf("读取模型密钥 %s 失败：%w", account, err)
			}
			value = keychainValue
		}
		if value == "" {
			value = fallback(account)
		}
		values[account] = value
	}
	return values, nil
}

// 守护进程重启子进程时仍用应用启动时的快照。Hub 密钥通过 stdin，独立 Worker 用 Keychain 注入模型密钥。
func (m ModelConfig) RuntimeInput(settings Settings, inherited []string) ([]byte, []string, error) {
	values, err := m.values(settings.Mode, settings.Evaluate)
	if err != nil {
		return nil, nil, err
	}
	// 旧配置里不再使用的密钥也不能通过环境变量传给子进程。
	omit := map[string]bool{"JEV_API_KEY": true, "BRUMA_APP_MODE": true, "BRUMA_APP_INPUT": true}
	for _, model := range settings.Evaluate {
		omit[model.Env] = true
	}
	env := make([]string, 0, len(inherited)+2)
	for _, entry := range inherited {
		name, _, _ := strings.Cut(entry, "=")
		if !omit[name] {
			env = append(env, entry)
		}
	}
	env = append(env, "BRUMA_APP_MODE="+settings.Mode, "BRUMA_APP_INPUT=1")
	input, err := json.Marshal(struct {
		Settings json.RawMessage   `json:"settings"`
		Keys     map[string]string `json:"keys"`
	}{settings.source, values})
	return input, env, err
}

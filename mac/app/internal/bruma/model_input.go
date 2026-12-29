package bruma

import (
	"encoding/json"
	"fmt"
	"strings"
)

// 只有查无此项才返回空串，拒绝访问不能当作没配置。
type SecretStore interface {
	Get(account string) (string, error)
	Set(account, value string) error
}

type ModelConfig struct {
	Store  SecretStore
	Lookup func(string) string
}

func (m ModelConfig) values(models []EvaluationModel) (map[string]string, error) {
	lookup := func(name string) string {
		if m.Lookup != nil {
			return m.Lookup(name)
		}
		return ""
	}
	values := map[string]string{"JEV_BASE_URL": lookup("JEV_BASE_URL")}
	if len(models) > 0 && environmentName.MatchString(models[0].Env) {
		account := models[0].Env
		var value string
		if m.Store != nil {
			stored, err := m.Store.Get(account)
			if err != nil {
				return nil, fmt.Errorf("读取模型密钥 %s 失败：%w", account, err)
			}
			value = stored
		}
		if value == "" {
			value = lookup(account)
		}
		values[account] = value
	}
	return values, nil
}

// 只通过 stdin 传递模型凭据；独立模式启动时仅传环境兜底。
func (m ModelConfig) RuntimeInput(settings Settings, inherited []string) ([]byte, []string, error) {
	values, err := m.values(settings.Evaluate)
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

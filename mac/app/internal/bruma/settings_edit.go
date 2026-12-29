package bruma

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
)

// EditableSettings exposes the user-managed subset of executor.json.
type EditableSettings struct {
	Mode          string            `json:"mode"`
	Worker        string            `json:"worker"`
	Host          string            `json:"host"`
	Hub           string            `json:"hub,omitempty"`
	Tunnel        *Tunnel           `json:"tunnel,omitempty"`
	WorkRoot      string            `json:"workRoot"`
	ProjectsRoot  string            `json:"projectsRoot"`
	Owners        []string          `json:"owners"`
	Exclude       []string          `json:"exclude"`
	Production    []string          `json:"production"`
	ModelBaseURL  string            `json:"modelBaseURL"`
	Evaluate      []EvaluationModel `json:"evaluate"`
	EvaluationBox string            `json:"evaluationBox"`
	ConfirmPaths  []string          `json:"confirmPaths"`
	CICDEnabled   bool              `json:"cicdEnabled"`
	Secrets       SecretStatus      `json:"secrets"`
	NeedsRestart  bool              `json:"needsRestart"`
}

type SecretStatus struct {
	JevAPIKey bool            `json:"jevApiKey"`
	Models    map[string]bool `json:"models"`
}

type SettingsInput struct {
	Mode          string            `json:"mode"`
	Worker        string            `json:"worker"`
	Host          string            `json:"host"`
	Hub           string            `json:"hub"`
	Tunnel        *Tunnel           `json:"tunnel"`
	WorkRoot      string            `json:"workRoot"`
	ProjectsRoot  string            `json:"projectsRoot"`
	Owners        []string          `json:"owners"`
	Exclude       []string          `json:"exclude"`
	Production    []string          `json:"production"`
	ModelBaseURL  string            `json:"modelBaseURL"`
	Evaluate      []EvaluationModel `json:"evaluate"`
	EvaluationBox string            `json:"evaluationBox"`
	ConfirmPaths  []string          `json:"confirmPaths"`
	CICDEnabled   bool              `json:"cicdEnabled"`
}

func (s *DashboardService) editableFrom(raw map[string]any) EditableSettings {
	var out EditableSettings
	encoded, _ := json.Marshal(raw)
	_ = json.Unmarshal(encoded, &out)
	if len(out.Evaluate) > 1 {
		out.Evaluate = out.Evaluate[:1]
	}
	if out.Mode == "" {
		out.Mode = s.Settings.Mode
	}
	if out.Mode == "" {
		out.Mode = "standalone"
	}
	if out.EvaluationBox == "" {
		out.EvaluationBox = "worker"
	}
	return out
}

func (s *DashboardService) GetSettings() (EditableSettings, error) {
	raw, err := readSettingsObject(s.SettingsPath)
	if err != nil {
		return EditableSettings{}, err
	}
	out := s.editableFrom(raw)
	out.Secrets, err = s.secretStatus(out.Mode, out.Evaluate)
	if err != nil {
		return EditableSettings{}, err
	}
	out.NeedsRestart = s.needsRestart(out)
	if out.ModelBaseURL == "" && s.Settings.Mode == "hub" {
		out.ModelBaseURL = s.legacyValue("JEV_BASE_URL")
	}
	out.CICDEnabled = out.Mode == "standalone" && cicdEnabled(s.SettingsPath)
	return out, nil
}

func (s *DashboardService) needsRestart(saved EditableSettings) bool {
	running := s.Settings
	if saved.Mode != running.Mode || saved.Worker != running.Worker || saved.Host != running.Host {
		return true
	}
	if running.Mode == "standalone" {
		return false
	}
	var raw map[string]any
	if s.hubSecretSaved.Load() || json.Unmarshal(running.source, &raw) != nil {
		return true
	}
	// 中台仍使用启动快照。界面状态和空列表的不同表示不算配置变化。
	normalize := func(v EditableSettings) EditableSettings {
		v.Secrets, v.CICDEnabled, v.NeedsRestart = SecretStatus{}, false, false
		for _, list := range []*[]string{&v.Owners, &v.Exclude, &v.Production, &v.ConfirmPaths} {
			if len(*list) == 0 {
				*list = nil
			}
		}
		if len(v.Evaluate) == 0 {
			v.Evaluate = nil
		}
		return v
	}
	return !reflect.DeepEqual(normalize(saved), normalize(s.editableFrom(raw)))
}

func (s *DashboardService) SetSecret(account, value string) error {
	if s.Models.Store == nil {
		return fmt.Errorf("本机密钥文件不可用（需 0600 权限，不写入仓库和环境变量）")
	}
	if strings.TrimSpace(value) == "" {
		return fmt.Errorf("密钥不能为空")
	}
	if !environmentName.MatchString(account) {
		return fmt.Errorf("不允许保存这个密钥名")
	}
	allowed := account == "JEV_API_KEY" && s.Settings.Mode == "hub"
	if !allowed {
		raw, err := readSettingsObject(s.SettingsPath)
		if err != nil {
			return err
		}
		if configured, ok := raw["mode"].(string); ok && configured != "" && configured != s.Settings.Mode {
			return fmt.Errorf("请先重启 Bruma.app 以应用新的运行模式")
		}
		allowed = account == "JEV_API_KEY" && s.Settings.Mode == "hub"
		if models, ok := raw["evaluate"].([]any); ok && len(models) > 0 {
			model, ok := models[0].(map[string]any)
			allowed = ok && model["env"] == account
		}
	}
	if !allowed {
		return fmt.Errorf("请先保存使用这个密钥名的评估模型")
	}
	if err := s.Models.Store.Set(account, value); err != nil {
		return err
	}
	if s.Settings.Mode == "hub" {
		s.hubSecretSaved.Store(true)
	}
	return nil
}

func (s *DashboardService) SaveSettings(input SettingsInput) (EditableSettings, error) {
	if s.Problem != nil {
		return EditableSettings{}, s.Problem
	}
	if err := validateSettingsInput(input); err != nil {
		return EditableSettings{}, err
	}
	raw, err := readSettingsObject(s.SettingsPath)
	if err != nil {
		return EditableSettings{}, err
	}
	putEditable(raw, input)
	var oldWorker []byte
	workerExists := false
	if input.Mode == "standalone" {
		oldWorker, workerExists, err = readCICDState(s.SettingsPath)
		if err != nil {
			return EditableSettings{}, err
		}
		if err := writeCICDEnabled(s.SettingsPath, input.CICDEnabled); err != nil {
			return EditableSettings{}, err
		}
	}
	if err := writeSettingsObject(s.SettingsPath, raw); err != nil {
		if input.Mode == "standalone" {
			worker := filepath.Join(filepath.Dir(s.SettingsPath), "worker.json")
			if workerExists {
				if rollbackErr := writeAtomicBytes(worker, oldWorker); rollbackErr != nil {
					return EditableSettings{}, fmt.Errorf("保存 executor.json 失败，恢复 CI/CD 开关也失败：%v；%w", rollbackErr, err)
				}
			} else if rollbackErr := os.Remove(worker); rollbackErr != nil && !os.IsNotExist(rollbackErr) {
				return EditableSettings{}, fmt.Errorf("保存 executor.json 失败，撤销 CI/CD 开关也失败：%v；%w", rollbackErr, err)
			}
		}
		return EditableSettings{}, err
	}
	status, statusErr := s.secretStatus(input.Mode, input.Evaluate)
	if statusErr != nil {
		return EditableSettings{}, statusErr
	}
	out := s.editableFrom(raw)
	out.Secrets = status
	out.NeedsRestart = s.needsRestart(out)
	out.CICDEnabled = input.Mode == "standalone" && input.CICDEnabled
	return out, nil
}

func putEditable(raw map[string]any, input SettingsInput) {
	raw["mode"] = input.Mode
	raw["worker"] = input.Worker
	raw["host"] = input.Host
	raw["workRoot"] = input.WorkRoot
	raw["projectsRoot"] = input.ProjectsRoot
	raw["modelBaseURL"] = input.ModelBaseURL
	delete(raw, "criticModel")
	delete(raw, "criticFallback")
	raw["evaluate"] = input.Evaluate
	if input.Mode == "hub" {
		raw["owners"] = input.Owners
		raw["exclude"] = input.Exclude
		raw["production"] = input.Production
		raw["evaluationBox"] = input.EvaluationBox
		raw["confirmPaths"] = input.ConfirmPaths
		raw["hub"] = input.Hub
		if input.Tunnel == nil {
			delete(raw, "tunnel")
		} else {
			raw["tunnel"] = input.Tunnel
		}
	} else {
		delete(raw, "hub")
		delete(raw, "tunnel")
		delete(raw, "owners")
		delete(raw, "exclude")
		delete(raw, "production")
		delete(raw, "confirmPaths")
		delete(raw, "evaluationBox")
	}
}

var environmentName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

func validateSettingsInput(input SettingsInput) error {
	if input.Mode != "standalone" && input.Mode != "hub" {
		return fmt.Errorf("运行模式只支持 standalone 或 hub")
	}
	for name, value := range map[string]string{"Worker 名称": input.Worker, "主机名称": input.Host, "工作目录": input.WorkRoot, "项目目录": input.ProjectsRoot} {
		if strings.TrimSpace(value) == "" {
			return fmt.Errorf("%s 不能为空", name)
		}
	}
	if input.Mode == "hub" && strings.TrimSpace(input.Hub) == "" {
		return fmt.Errorf("中台地址不能为空")
	}
	if input.Tunnel != nil && (strings.TrimSpace(input.Tunnel.Host) == "" || input.Tunnel.Local <= 0 || input.Tunnel.Remote <= 0) {
		return fmt.Errorf("SSH 隧道要写主机、本地端口和远端端口")
	}
	if len(input.Evaluate) > 1 {
		return fmt.Errorf("只支持配置一个评估模型")
	}
	for _, model := range input.Evaluate {
		env := strings.TrimSpace(model.Env)
		if !environmentName.MatchString(env) || strings.TrimSpace(model.Model) == "" {
			return fmt.Errorf("评估模型的环境变量名或模型名无效")
		}
	}
	return nil
}

// 每次打开登记对话框都读已保存的目录，不依赖应用启动时的快照。
func PickerDirectory(settingsPath, home string) string {
	raw, _ := readSettingsObject(settingsPath)
	root, _ := raw["projectsRoot"].(string)
	root = strings.TrimSpace(root)
	switch {
	case root == "":
		root = filepath.Join(home, "Project")
	case root == "~":
		return home
	case !filepath.IsAbs(root):
		root = filepath.Join(home, strings.TrimPrefix(root, "~/"))
	}
	root = filepath.Clean(root)
	if info, err := os.Stat(root); err == nil && info.IsDir() {
		return root
	}
	return home
}

func readSettingsObject(path string) (map[string]any, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var value map[string]any
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil, fmt.Errorf("%s 不是合法的 JSON：%w", path, err)
	}
	if value == nil {
		return nil, fmt.Errorf("%s 必须是 JSON 对象", path)
	}
	return value, nil
}

func writeSettingsObject(path string, value map[string]any) error {
	data, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	return writeAtomicBytes(path, append(data, '\n'))
}

func writeAtomicBytes(path string, data []byte) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".bruma-settings-*")
	if err != nil {
		return err
	}
	temp := file.Name()
	defer os.Remove(temp)
	if err := file.Chmod(0o600); err != nil {
		_ = file.Close()
		return err
	}
	if _, err := file.Write(data); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Rename(temp, path)
}

func readCICDState(path string) ([]byte, bool, error) {
	file := filepath.Join(filepath.Dir(path), "worker.json")
	if err := validateWorkerFile(file); err != nil {
		return nil, false, err
	}
	data, err := os.ReadFile(file)
	if os.IsNotExist(err) {
		return nil, false, nil
	}
	return data, err == nil, err
}

func validateWorkerFile(path string) error {
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	var worker map[string]any
	if err := json.Unmarshal(data, &worker); err != nil || worker == nil || len(worker) != 1 {
		return fmt.Errorf("CI/CD 开关配置损坏，请核对 %s", path)
	}
	if _, ok := worker["enabled"].(bool); !ok {
		return fmt.Errorf("CI/CD 开关配置损坏，请核对 %s 的 enabled 布尔值", path)
	}
	return nil
}

func writeCICDEnabled(path string, enabled bool) error {
	file := filepath.Join(filepath.Dir(path), "worker.json")
	if err := validateWorkerFile(file); err != nil {
		return err
	}
	return writeSettingsObject(file, map[string]any{"enabled": enabled})
}

func cicdEnabled(path string) bool {
	file := filepath.Join(filepath.Dir(path), "worker.json")
	if validateWorkerFile(file) != nil {
		return false
	}
	raw, err := os.ReadFile(file)
	if os.IsNotExist(err) {
		return true
	}
	if err != nil {
		return false
	}
	var value struct {
		Enabled bool `json:"enabled"`
	}
	if json.Unmarshal(raw, &value) != nil {
		return false
	}
	return value.Enabled
}

func (s *DashboardService) legacyValue(account string) string {
	if s.Models.Lookup != nil {
		if value := s.Models.Lookup(account); value != "" {
			return value
		}
	}
	values, err := readEnvFile(s.Models.EnvFile)
	if err != nil {
		return ""
	}
	return values[account]
}

func (s *DashboardService) secretStatus(mode string, models []EvaluationModel) (SecretStatus, error) {
	var status SecretStatus
	values, err := s.Models.values(mode, models)
	if err != nil {
		return status, err
	}
	status = SecretStatus{JevAPIKey: mode == "hub" && values["JEV_API_KEY"] != "", Models: map[string]bool{}}
	if len(models) > 0 && models[0].Env != "" {
		status.Models[models[0].Env] = values[models[0].Env] != ""
	}
	return status, nil
}

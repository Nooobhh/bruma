package bruma

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// EditableSettings exposes the user-managed subset of executor.json.
type EditableSettings struct {
	Worker       string            `json:"worker"`
	Host         string            `json:"host"`
	WorkRoot     string            `json:"workRoot"`
	ProjectsRoot string            `json:"projectsRoot"`
	ModelBaseURL string            `json:"modelBaseURL"`
	Evaluate     []EvaluationModel `json:"evaluate"`
	CICDEnabled  bool              `json:"cicdEnabled"`
	Secrets      SecretStatus      `json:"secrets"`
	NeedsRestart bool              `json:"needsRestart"`
}

type SecretStatus struct {
	Models map[string]bool `json:"models"`
}

type SettingsInput struct {
	Worker       string            `json:"worker"`
	Host         string            `json:"host"`
	WorkRoot     string            `json:"workRoot"`
	ProjectsRoot string            `json:"projectsRoot"`
	ModelBaseURL string            `json:"modelBaseURL"`
	Evaluate     []EvaluationModel `json:"evaluate"`
	CICDEnabled  bool              `json:"cicdEnabled"`
}

func editableFrom(raw map[string]any) EditableSettings {
	var out EditableSettings
	encoded, _ := json.Marshal(raw)
	_ = json.Unmarshal(encoded, &out)
	if len(out.Evaluate) > 1 {
		out.Evaluate = out.Evaluate[:1]
	}
	return out
}

func (s *DashboardService) GetSettings() (EditableSettings, error) {
	raw, err := readSettingsObject(s.SettingsPath)
	if err != nil {
		return EditableSettings{}, err
	}
	out := editableFrom(raw)
	out.Secrets, err = s.secretStatus(out.Evaluate)
	if err != nil {
		return EditableSettings{}, err
	}
	out.NeedsRestart = s.needsRestart(out)
	out.CICDEnabled = cicdEnabled(s.SettingsPath)
	return out, nil
}

func (s *DashboardService) needsRestart(saved EditableSettings) bool {
	running := s.Settings
	return saved.Worker != running.Worker || saved.Host != running.Host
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
	raw, err := readSettingsObject(s.SettingsPath)
	if err != nil {
		return err
	}
	models := editableFrom(raw).Evaluate
	if raw["mode"] != "standalone" || len(models) == 0 || models[0].Env != account {
		return fmt.Errorf("请先保存使用这个密钥名的评估模型")
	}
	return s.Models.Store.Set(account, value)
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
	if raw["mode"] != "standalone" {
		return EditableSettings{}, fmt.Errorf("executor.json 已不再是独立 Worker 设置，拒绝保存过期表单")
	}
	putEditable(raw, input)
	oldWorker, workerExists, err := readCICDState(s.SettingsPath)
	if err != nil {
		return EditableSettings{}, err
	}
	if err := writeCICDEnabled(s.SettingsPath, input.CICDEnabled); err != nil {
		return EditableSettings{}, err
	}
	if err := writeSettingsObject(s.SettingsPath, raw); err != nil {
		worker := filepath.Join(filepath.Dir(s.SettingsPath), "worker.json")
		if workerExists {
			if rollbackErr := writeAtomicBytes(worker, oldWorker); rollbackErr != nil {
				return EditableSettings{}, fmt.Errorf("保存 executor.json 失败，恢复 CI/CD 开关也失败：%v；%w", rollbackErr, err)
			}
		} else if rollbackErr := os.Remove(worker); rollbackErr != nil && !os.IsNotExist(rollbackErr) {
			return EditableSettings{}, fmt.Errorf("保存 executor.json 失败，撤销 CI/CD 开关也失败：%v；%w", rollbackErr, err)
		}
		return EditableSettings{}, err
	}
	status, statusErr := s.secretStatus(input.Evaluate)
	if statusErr != nil {
		return EditableSettings{}, statusErr
	}
	out := editableFrom(raw)
	out.Secrets = status
	out.NeedsRestart = s.needsRestart(out)
	out.CICDEnabled = input.CICDEnabled
	return out, nil
}

func putEditable(raw map[string]any, input SettingsInput) {
	raw["mode"] = "standalone"
	raw["worker"] = input.Worker
	raw["host"] = input.Host
	raw["workRoot"] = input.WorkRoot
	raw["projectsRoot"] = input.ProjectsRoot
	raw["modelBaseURL"] = input.ModelBaseURL
	raw["evaluate"] = input.Evaluate
	for _, key := range []string{"hub", "ssh", "tunnel", "criticModel", "criticFallback", "owner", "owners", "exclude", "production", "confirmPaths", "evaluationBox"} {
		delete(raw, key)
	}
}

var environmentName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

func validateSettingsInput(input SettingsInput) error {
	for name, value := range map[string]string{"Worker 名称": input.Worker, "主机名称": input.Host, "工作目录": input.WorkRoot, "项目目录": input.ProjectsRoot} {
		if strings.TrimSpace(value) == "" {
			return fmt.Errorf("%s 不能为空", name)
		}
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

func (s *DashboardService) secretStatus(models []EvaluationModel) (SecretStatus, error) {
	var status SecretStatus
	values, err := s.Models.values(models)
	if err != nil {
		return status, err
	}
	status = SecretStatus{Models: map[string]bool{}}
	if len(models) > 0 && models[0].Env != "" {
		status.Models[models[0].Env] = values[models[0].Env] != ""
	}
	return status, nil
}

package bruma

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func testSettingsInput() SettingsInput {
	return SettingsInput{
		Worker: "worker-2", Host: "mac-2", WorkRoot: "/work-2", ProjectsRoot: "/projects-2",
		ModelBaseURL: "https://model.example",
		Evaluate:     []EvaluationModel{{Env: "MODEL_KEY", Model: "reviewer", Reasoning: true}}, CICDEnabled: false,
	}
}

func TestGetSettingsHidesSecrets(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "executor.json")
	if err := os.WriteFile(path, []byte(`{"repo":"/repo","worker":"worker","host":"mac","log":"/log","node":"/node","mode":"standalone","evaluate":[{"env":"MODEL_KEY","model":"reviewer"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	service := &DashboardService{SettingsPath: path, Settings: Settings{Mode: "standalone"}, Models: ModelConfig{Store: &memorySecretStore{values: map[string]string{"MODEL_KEY": "model-key"}}}}
	got, err := service.GetSettings()
	if err != nil {
		t.Fatal(err)
	}
	if got.ModelBaseURL != "" || !got.Secrets.Models["MODEL_KEY"] {
		t.Fatalf("设置或密钥状态：%+v", got)
	}
	encoded, err := json.Marshal(got)
	if err != nil || strings.Contains(string(encoded), "model-key") {
		t.Fatal("前端响应不得包含密钥")
	}
}

func TestPickerDirectory(t *testing.T) {
	home := t.TempDir()
	path := filepath.Join(home, "executor.json")
	project, code := filepath.Join(home, "Project"), filepath.Join(home, "code")
	for _, dir := range []string{project, code} {
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if got := PickerDirectory(path, home); got != project {
		t.Fatalf("没有设置时应从 Project 打开：%s", got)
	}
	outside := t.TempDir()
	for _, tc := range []struct{ root, want string }{
		{outside, outside}, {"~/code", code}, {" code/ ", code}, {"~", home},
		{"~/missing", home}, {path, home}, {"", project},
	} {
		if err := writeSettingsObject(path, map[string]any{"projectsRoot": tc.root}); err != nil {
			t.Fatal(err)
		}
		if got := PickerDirectory(path, home); got != tc.want {
			t.Errorf("projectsRoot=%q：得到 %q，期望 %q", tc.root, got, tc.want)
		}
	}
}

func TestSaveSettingsRemovesLegacyFields(t *testing.T) {
	path := write(t, `{"repo":"/repo","worker":"worker","host":"mac","log":"/log","node":"/node","mode":"standalone","hub":{},"tunnel":"old","ssh":true,"criticModel":"old","criticFallback":"old","owner":"old","owners":[],"exclude":[],"production":[],"confirmPaths":true,"evaluationBox":42}`)
	running, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	service := &DashboardService{SettingsPath: path, Settings: running}
	if _, err := service.SaveSettings(testSettingsInput()); err != nil {
		t.Fatal(err)
	}
	var saved map[string]any
	decodeFile(t, path, &saved)
	if saved["mode"] != "standalone" || saved["projectsRoot"] != testSettingsInput().ProjectsRoot {
		t.Fatal("未保存独立设置")
	}
	for _, key := range []string{"hub", "tunnel", "ssh", "criticModel", "criticFallback", "owner", "owners", "exclude", "production", "confirmPaths", "evaluationBox"} {
		if _, exists := saved[key]; exists {
			t.Errorf("仍保留旧字段 %s", key)
		}
	}
}

func TestSaveSettingsRejectsReplacedInstallation(t *testing.T) {
	path := write(t, `{"repo":"/repo","worker":"worker","host":"mac","log":"/log","node":"/node","mode":"hub","hub":"http://legacy.invalid"}`)
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	service := &DashboardService{SettingsPath: path, Settings: Settings{Mode: "standalone"}}
	if _, err := service.SaveSettings(testSettingsInput()); err == nil {
		t.Fatal("stale standalone settings must not overwrite a replaced installation")
	}
	after, err := os.ReadFile(path)
	if err != nil || string(after) != string(before) {
		t.Fatalf("replaced installation changed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(path), "worker.json")); !os.IsNotExist(err) {
		t.Fatalf("stale settings created Worker state: %v", err)
	}
}

func TestSaveSettingsPreservesUnknownFieldsAndWorkerMetadata(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "executor.json")
	original := `{"repo":"/repo","worker":"worker","host":"mac","log":"/log","node":"/node","mode":"standalone","future":{"keep":true},"modelBaseURL":"old"}`
	if err := os.WriteFile(path, []byte(original), 0o600); err != nil {
		t.Fatal(err)
	}
	worker := filepath.Join(dir, "worker.json")
	if err := os.WriteFile(worker, []byte(`{"enabled":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	running, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	service := &DashboardService{SettingsPath: path, Settings: running, Models: ModelConfig{Store: &memorySecretStore{values: map[string]string{}}}}
	input := testSettingsInput()
	input.Worker, input.Host = running.Worker, running.Host
	got, err := service.SaveSettings(input)
	if err != nil {
		t.Fatal(err)
	}
	if got.NeedsRestart || got.CICDEnabled {
		t.Fatalf("保存结果：%+v", got)
	}
	var saved, savedWorker map[string]any
	decodeFile(t, path, &saved)
	decodeFile(t, worker, &savedWorker)
	if saved["future"].(map[string]any)["keep"] != true || len(savedWorker) != 1 || savedWorker["enabled"] != false {
		t.Fatalf("设置没有保留 executor.json 未知字段或写出错误的 worker.json：executor=%v worker=%v", saved, savedWorker)
	}
	if _, err := os.Stat(path + ".new"); !os.IsNotExist(err) {
		t.Fatalf("原子写入临时文件残留：%v", err)
	}
	again, err := service.GetSettings()
	if err != nil || again.NeedsRestart {
		t.Fatalf("独立模式热更新不应要求重启：%+v %v", again, err)
	}
}

func TestSaveSettingsRejectsMultipleEvaluationModels(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "executor.json")
	original := `{"repo":"/repo","worker":"worker","host":"mac","log":"/log","node":"/node","mode":"standalone"}`
	if err := os.WriteFile(path, []byte(original), 0o600); err != nil {
		t.Fatal(err)
	}
	input := testSettingsInput()
	input.Evaluate = append(input.Evaluate, EvaluationModel{Env: "OTHER_KEY", Model: "other"})
	service := &DashboardService{SettingsPath: path, Settings: Settings{Mode: "standalone"}}
	if _, err := service.SaveSettings(input); err == nil {
		t.Fatal("多个评估模型必须被拒绝")
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != original {
		t.Fatalf("拒绝多个模型时设置不得修改：%s %v", data, err)
	}
}

func TestSaveSettingsRejectsInvalidInput(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "executor.json")
	if err := os.WriteFile(path, []byte(`{"repo":"/repo","worker":"worker","host":"mac","log":"/log","node":"/node","mode":"standalone"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	service := &DashboardService{SettingsPath: path, Settings: Settings{Mode: "standalone"}}
	bad := testSettingsInput()
	bad.WorkRoot = ""
	if _, err := service.SaveSettings(bad); err == nil {
		t.Fatal("空工作目录应被拒绝")
	}
}

func TestSaveSettingsRejectsCorruptWorkerWithoutPartialWrites(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "executor.json")
	original := `{"repo":"/repo","worker":"worker","host":"mac","log":"/log","node":"/node","mode":"standalone"}`
	if err := os.WriteFile(path, []byte(original), 0o600); err != nil {
		t.Fatal(err)
	}
	worker := filepath.Join(dir, "worker.json")
	corrupt := `{"enabled":true,"unexpected":true}`
	if err := os.WriteFile(worker, []byte(corrupt), 0o600); err != nil {
		t.Fatal(err)
	}
	service := &DashboardService{SettingsPath: path, Settings: Settings{Mode: "standalone"}}
	if _, err := service.SaveSettings(testSettingsInput()); err == nil {
		t.Fatal("损坏的 Worker 开关必须被拒绝")
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != original {
		t.Fatalf("开关损坏时不能部分保存 executor.json：%s %v", data, err)
	}
	if data, err := os.ReadFile(worker); err != nil || string(data) != corrupt {
		t.Fatalf("开关损坏时不能改写 worker.json：%s %v", data, err)
	}
	if cicdEnabled(path) {
		t.Fatal("损坏的开关不能显示为已开启")
	}
}

func TestLegacyEvaluationUsesOnlyFirstAccount(t *testing.T) {
	path := filepath.Join(t.TempDir(), "executor.json")
	raw := `{"mode":"standalone","evaluate":[{"env":"MODEL_KEY","model":"first"},{"env":"OTHER_KEY","model":"ignored"}]}`
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	store := &memorySecretStore{values: map[string]string{"MODEL_KEY": "first-key", "OTHER_KEY": "old-key"}}
	service := &DashboardService{SettingsPath: path, Settings: Settings{Mode: "standalone"}, Models: ModelConfig{Store: store}}
	got, err := service.GetSettings()
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Evaluate) != 1 || got.Evaluate[0].Model != "first" || len(got.Secrets.Models) != 1 || !got.Secrets.Models["MODEL_KEY"] {
		t.Errorf("设置只能展示首个评估模型和对应密钥状态：%+v", got)
	}
	if err := service.SetSecret("OTHER_KEY", "new-key"); err == nil || store.values["OTHER_KEY"] != "old-key" {
		t.Error("不能改写旧列表中其他模型的密钥")
	}
	if err := service.SetSecret("MODEL_KEY", "updated"); err != nil || store.values["MODEL_KEY"] != "updated" {
		t.Error("首个模型应沿用原来的本机密钥存储账户")
	}
}

func TestSetSecretOnlyAllowsConfiguredAccounts(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "executor.json")
	if err := os.WriteFile(path, []byte(`{"mode":"standalone","evaluate":[{"env":"MODEL_KEY","model":"reviewer"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	store := &memorySecretStore{values: map[string]string{}}
	service := &DashboardService{SettingsPath: path, Settings: Settings{Mode: "standalone"}, Models: ModelConfig{Store: store}}
	if err := service.SetSecret("MODEL_KEY", "secret"); err != nil || store.values["MODEL_KEY"] != "secret" {
		t.Fatalf("已声明模型密钥应可保存：%v %v", err, store.values)
	}
	if err := service.SetSecret("UNDECLARED_KEY", "secret"); err == nil {
		t.Fatal("未声明的环境变量不应可写入本机密钥存储")
	}
	if err := service.SetSecret("JEV_API_KEY", "secret"); err == nil {
		t.Fatal("不接受未声明的旧密钥名")
	}
}

func decodeFile(t *testing.T, path string, target any) {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, target); err != nil {
		t.Fatal(err)
	}
}

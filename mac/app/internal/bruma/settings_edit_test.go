package bruma

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func testSettingsInput() SettingsInput {
	return SettingsInput{
		Mode: "standalone", Worker: "worker-2", Host: "mac-2", WorkRoot: "/work-2", ProjectsRoot: "/projects-2",
		Owners: []string{"example"}, Exclude: []string{"private"}, Production: []string{"prod"},
		ModelBaseURL: "https://model.example",
		Evaluate:     []EvaluationModel{{Env: "MODEL_KEY", Model: "reviewer", Reasoning: true}}, EvaluationBox: "worker", ConfirmPaths: []string{"migrations/**"}, CICDEnabled: false,
	}
}

func TestGetSettingsHidesSecretsAndReadsLegacyValues(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "executor.json")
	if err := os.WriteFile(path, []byte(`{"repo":"/repo","worker":"worker","host":"mac","log":"/log","node":"/node","mode":"standalone","evaluate":[{"env":"MODEL_KEY","model":"reviewer"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	legacy := filepath.Join(dir, "jev.env")
	if err := os.WriteFile(legacy, []byte("JEV_BASE_URL=https://legacy.example\nCRITIC_MODEL=legacy-critic\nJEV_API_KEY=do-not-return\nMODEL_KEY=model-secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	service := &DashboardService{SettingsPath: path, Settings: Settings{Mode: "standalone"}, Models: ModelConfig{Store: &memorySecretStore{values: map[string]string{"MODEL_KEY": "model-key"}}, EnvFile: legacy}}
	got, err := service.GetSettings()
	if err != nil {
		t.Fatal(err)
	}
	if got.ModelBaseURL != "https://legacy.example" || got.Secrets.JevAPIKey || !got.Secrets.Models["MODEL_KEY"] {
		t.Fatalf("设置或密钥状态：%+v", got)
	}
	encoded, _ := json.Marshal(got)
	if string(encoded) == "" || containsSecret(string(encoded), "do-not-return") || containsSecret(string(encoded), "model-secret") || containsSecret(string(encoded), "keychain-secret") {
		t.Fatalf("前端响应泄露密钥：%s", encoded)
	}
}

func containsSecret(value, secret string) bool {
	return len(secret) > 0 && len(value) >= len(secret) && strings.Contains(value, secret)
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

func TestSaveSettingsProjectFieldsByMode(t *testing.T) {
	for _, mode := range []string{"standalone", "hub"} {
		t.Run(mode, func(t *testing.T) {
			home := t.TempDir()
			path := filepath.Join(home, "executor.json")
			raw := `{"owners":["old"],"exclude":["old"],"production":["old"],"confirmPaths":["old"],"evaluationBox":"old"}`
			if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
				t.Fatal(err)
			}
			service := &DashboardService{SettingsPath: path, Settings: Settings{Mode: mode}}
			input := testSettingsInput()
			input.Mode, input.Hub, input.ProjectsRoot = mode, "http://hub", t.TempDir()
			input.EvaluationBox = "custom"
			if _, err := service.SaveSettings(input); err != nil {
				t.Fatal(err)
			}
			if got := PickerDirectory(path, home); got != input.ProjectsRoot {
				t.Errorf("保存后未立即使用新目录：%s", got)
			}
			if mode == "standalone" {
				var saved map[string]any
				decodeFile(t, path, &saved)
				for _, key := range []string{"owners", "exclude", "production", "confirmPaths", "evaluationBox"} {
					if _, ok := saved[key]; ok {
						t.Errorf("独立模式应移除 %s", key)
					}
				}
				return
			}
			got, err := service.GetSettings()
			if err != nil || got.Hub != input.Hub || got.EvaluationBox != input.EvaluationBox ||
				!slices.Equal(got.Owners, input.Owners) || !slices.Equal(got.Exclude, input.Exclude) ||
				!slices.Equal(got.Production, input.Production) || !slices.Equal(got.ConfirmPaths, input.ConfirmPaths) {
				t.Errorf("中台模式设置未正确读回：%+v %v", got, err)
			}
		})
	}
}

func TestSaveSettingsRemovesLegacyCriticSettings(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "executor.json")
	if err := os.WriteFile(path, []byte(`{"repo":"/repo","worker":"worker","host":"mac","log":"/log","node":"/node","mode":"standalone","criticModel":"old","criticFallback":"old-fallback"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	service := &DashboardService{SettingsPath: path, Settings: Settings{Mode: "standalone"}}
	if _, err := service.SaveSettings(testSettingsInput()); err != nil {
		t.Fatal(err)
	}
	var saved map[string]any
	decodeFile(t, path, &saved)
	if _, exists := saved["criticModel"]; exists {
		t.Fatalf("保存后仍有旧批评模型设置：%v", saved)
	}
	if _, exists := saved["criticFallback"]; exists {
		t.Fatalf("保存后仍有旧批评备用模型设置：%v", saved)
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
	service := &DashboardService{SettingsPath: path, Settings: Settings{Mode: "standalone"}, Models: ModelConfig{Store: &memorySecretStore{values: map[string]string{}}}}
	got, err := service.SaveSettings(testSettingsInput())
	if err != nil {
		t.Fatal(err)
	}
	if !got.NeedsRestart || got.CICDEnabled {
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
	if err != nil || !again.NeedsRestart {
		t.Fatalf("待重启状态没有持续：%+v %v", again, err)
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

func TestSaveSettingsRejectsInvalidInputAndModeSwitch(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "executor.json")
	if err := os.WriteFile(path, []byte(`{"repo":"/repo","worker":"worker","host":"mac","log":"/log","node":"/node","mode":"hub","hub":"http://hub"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	service := &DashboardService{SettingsPath: path, Settings: Settings{Mode: "hub"}}
	bad := testSettingsInput()
	bad.WorkRoot = ""
	if _, err := service.SaveSettings(bad); err == nil {
		t.Fatal("空工作目录应被拒绝")
	}
	bad = testSettingsInput()
	bad.Mode = "standalone"
	if _, err := service.SaveSettings(bad); err == nil {
		t.Fatal("运行中的模式切换应被拒绝")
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
		t.Fatal("standalone 不应接受 hub 凭据")
	}
	if err := os.WriteFile(path, []byte(`{"mode":"hub","evaluate":[{"env":"MODEL_KEY","model":"reviewer"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	service.Settings.Mode = "hub"
	if err := service.SetSecret("JEV_API_KEY", "secret"); err != nil {
		t.Fatal(err)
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

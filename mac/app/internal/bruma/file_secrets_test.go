package bruma

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFileSecretStore(t *testing.T) {
	store := FileSecretStore{Path: filepath.Join(t.TempDir(), "share", "secrets.json")}
	if got, err := store.Get("MODEL_KEY"); err != nil || got != "" {
		t.Fatalf("首次读取应为空：%v", err)
	}
	if _, err := os.Stat(store.Path); !os.IsNotExist(err) {
		t.Fatal("只读不应创建文件")
	}
	if err := store.Set("MODEL_KEY", "old"); err != nil {
		t.Fatal(err)
	}
	first, err := os.Stat(store.Path)
	if err != nil || first.Mode().Perm() != 0o600 {
		t.Fatalf("首次写入权限应为 0600：%v", err)
	}
	if err := store.Set("OTHER_KEY", "other-value"); err != nil {
		t.Fatal(err)
	}
	second, err := os.Stat(store.Path)
	if err != nil || os.SameFile(first, second) {
		t.Fatal("写入应原子替换文件")
	}
	const key = "new\"value\\with\nline"
	if err := store.Set("MODEL_KEY", key); err != nil {
		t.Fatal(err)
	}
	if err := store.Set("", "empty-account"); err == nil {
		t.Fatal("不应保存空账户名")
	}
	if err := store.Set("MODEL_KEY", " "); err == nil {
		t.Fatal("空密钥不应覆盖已有项")
	}
	last, err := os.Stat(store.Path)
	if err != nil || last.Mode().Perm() != 0o600 || os.SameFile(second, last) {
		t.Fatalf("更新应原子替换为权限 0600 的文件：%v", err)
	}
	var saved map[string]string
	decodeFile(t, store.Path, &saved)
	if len(saved) != 2 || saved["MODEL_KEY"] != key || saved["OTHER_KEY"] != "other-value" {
		t.Fatal("更新单项应保留其他账户")
	}
	for account, want := range map[string]string{"MODEL_KEY": key, "OTHER_KEY": "other-value", "UNKNOWN": ""} {
		if got, err := store.Get(account); err != nil || got != want {
			t.Errorf("%s 读取错误：%v", account, err)
		}
	}
}

func TestFileSecretStoreRejectsCorruption(t *testing.T) {
	store := FileSecretStore{Path: filepath.Join(t.TempDir(), "secrets.json")}
	for _, raw := range []string{``, `null`, `"sensitive"`, `["sensitive"]`, `{"MODEL_KEY":"sensitive"`, `{"sensitive":null}`, `{"sensitive":123}`} {
		if err := os.WriteFile(store.Path, []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
		value, readErr := store.Get("MODEL_KEY")
		if value != "" {
			t.Fatal("损坏时不能返回部分内容")
		}
		for _, err := range []error{readErr, store.Set("MODEL_KEY", "sensitive")} {
			if err == nil || !strings.Contains(err.Error(), "secrets.json") || strings.Contains(err.Error(), "sensitive") {
				t.Fatal("读写损坏文件应报错、指明文件且不含密钥")
			}
		}
		if after, err := os.ReadFile(store.Path); err != nil || string(after) != raw {
			t.Fatal("不能覆盖损坏的密钥文件")
		}
	}
}

func TestFileSecretOnlySentToStdin(t *testing.T) {
	dir := t.TempDir()
	settings := Settings{Mode: "standalone", Evaluate: testSettingsInput().Evaluate}
	service := &DashboardService{SettingsPath: filepath.Join(dir, "executor.json"), Settings: settings,
		Models: ModelConfig{Store: FileSecretStore{Path: filepath.Join(dir, "secrets.json")}, Lookup: func(name string) string {
			if name == "MODEL_KEY" {
				return "from-env"
			}
			return ""
		}}}
	if err := os.WriteFile(service.SettingsPath, []byte(`{"mode":"standalone"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := service.SaveSettings(testSettingsInput()); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"from-env", "from-file"} {
		if want == "from-file" {
			if err := service.SetSecret("MODEL_KEY", want); err != nil {
				t.Fatal(err)
			}
		}
		view, err := service.GetSettings()
		if err != nil || !view.Secrets.Models["MODEL_KEY"] {
			t.Fatalf("设置应显示已配置：%v", err)
		}
		response, _ := json.Marshal(view)
		raw, err := os.ReadFile(service.SettingsPath)
		if err != nil {
			t.Fatal(err)
		}
		input, env, err := service.Models.RuntimeInput(settings, []string{"MODEL_KEY=from-env"})
		if err != nil || !strings.Contains(string(input), `"MODEL_KEY":"`+want+`"`) {
			t.Fatalf("应优先从密钥文件读取，缺少时从环境读取：%v", err)
		}
		for _, output := range []string{string(response), string(raw), strings.Join(env, "\n")} {
			if strings.Contains(output, "from-env") || strings.Contains(output, "from-file") {
				t.Fatal("密钥不能进入界面响应、executor.json 或执行方环境")
			}
		}
	}
}

package bruma

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestSaveSettingsAllowsModeSwitchAndAppliesTargetModeFields(t *testing.T) {
	for _, tc := range []struct {
		name, from, to string
		old            string
	}{
		{name: "hub-to-standalone", from: "hub", to: "standalone", old: `{"mode":"hub","hub":"http://hub","owners":["old"],"exclude":["old"],"production":["old"],"confirmPaths":["old"],"evaluationBox":"old","future":{"keep":true}}`},
		{name: "standalone-to-hub", from: "standalone", to: "hub", old: `{"mode":"standalone","future":{"keep":true}}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "executor.json")
			if err := os.WriteFile(path, []byte(tc.old), 0o600); err != nil {
				t.Fatal(err)
			}
			service := &DashboardService{SettingsPath: path, Settings: Settings{Mode: tc.from}}
			input := testSettingsInput()
			input.Mode, input.Hub = tc.to, "http://hub"
			if _, err := service.SaveSettings(input); err != nil {
				t.Fatalf("切换 %s -> %s 不应失败：%v", tc.from, tc.to, err)
			}
			var saved map[string]any
			decodeFile(t, path, &saved)
			if saved["mode"] != tc.to || saved["projectsRoot"] != input.ProjectsRoot || saved["future"].(map[string]any)["keep"] != true {
				t.Fatalf("切换后未保存目标模式和未知字段：%v", saved)
			}
			if tc.to == "standalone" {
				for _, key := range []string{"owners", "exclude", "production", "confirmPaths", "evaluationBox", "hub", "tunnel"} {
					if _, ok := saved[key]; ok {
						t.Errorf("独立模式切换后仍保留 %s", key)
					}
				}
			} else {
				for _, key := range []string{"owners", "exclude", "production", "confirmPaths", "evaluationBox", "hub"} {
					if _, ok := saved[key]; !ok {
						t.Errorf("中台模式切换后缺少 %s", key)
					}
				}
			}
			var response EditableSettings
			data, _ := json.Marshal(saved)
			if err := json.Unmarshal(data, &response); err != nil {
				t.Fatal(err)
			}
			if response.Mode != tc.to {
				t.Fatalf("返回值模式错误：%+v", response)
			}
		})
	}
}

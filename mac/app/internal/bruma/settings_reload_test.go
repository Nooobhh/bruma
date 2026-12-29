package bruma

import (
	"errors"
	"path/filepath"
	"testing"
)

func TestSettingsRestartMatrix(t *testing.T) {
	for _, mode := range []string{"standalone", "hub"} {
		t.Run(mode, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "executor.json")
			initial := testSettingsInput()
			initial.Mode, initial.Hub = mode, "http://hub"
			raw := map[string]any{"repo": "/repo", "log": "/log", "node": "/node"}
			putEditable(raw, initial)
			if err := writeSettingsObject(path, raw); err != nil {
				t.Fatal(err)
			}
			settings, err := Load(path)
			if err != nil {
				t.Fatal(err)
			}
			s := &DashboardService{Settings: settings, SettingsPath: path, Models: ModelConfig{Store: &memorySecretStore{values: map[string]string{}}}}
			check := func(want bool) {
				t.Helper()
				got, err := s.GetSettings()
				if err != nil || got.NeedsRestart != want {
					t.Fatalf("GetSettings: needsRestart=%v, want %v, err=%v", got.NeedsRestart, want, err)
				}
			}
			save := func(input SettingsInput, want bool) {
				t.Helper()
				got, err := s.SaveSettings(input)
				if err != nil || got.NeedsRestart != want {
					t.Fatalf("SaveSettings: needsRestart=%v, want %v, err=%v", got.NeedsRestart, want, err)
				}
				check(want)
			}
			check(false)
			changed := initial
			changed.WorkRoot, changed.ProjectsRoot, changed.CICDEnabled = "/new-work", "/new-root", true
			changed.ModelBaseURL, changed.Evaluate = "", []EvaluationModel{{Env: "MODEL_KEY", Model: "next"}}
			save(changed, mode == "hub")
			save(initial, false)
			changed = initial
			changed.ModelBaseURL = "https://other.example"
			changed.Evaluate = []EvaluationModel{{Env: "MODEL_KEY", Model: "different"}}
			changed.ProjectsRoot, changed.CICDEnabled, changed.WorkRoot = "/elsewhere", true, "/elsewhere-work"
			save(changed, mode == "hub")
			save(initial, false)
			changed = initial
			changed.Host = "new-host"
			save(changed, true)
			save(initial, false)
			changed = initial
			changed.Mode = map[string]string{"hub": "standalone", "standalone": "hub"}[mode]
			save(changed, true)
			save(initial, false)
			changed = initial
			changed.Worker = "new-worker"
			save(changed, true)
			if err := s.SetSecret("MODEL_KEY", "test-value"); err != nil {
				t.Fatal(err)
			}
			check(true)
			save(initial, mode == "hub")
			if err := s.SetSecret("MODEL_KEY", "another-value"); err != nil {
				t.Fatal(err)
			}
			check(mode == "hub")
		})
	}
}

func TestRestartApp(t *testing.T) {
	s := &DashboardService{}
	if s.RestartApp() == nil {
		t.Fatal("未注入重启钩子")
	}
	failure := errors.New("failed")
	s.Restart = func() error { return failure }
	if !errors.Is(s.RestartApp(), failure) {
		t.Fatal("应返回钩子错误，允许重试")
	}
	entered, release, result := make(chan struct{}), make(chan struct{}), make(chan error)
	s.Restart = func() error {
		close(entered)
		<-release
		return nil
	}
	go func() { result <- s.RestartApp() }()
	<-entered
	if s.RestartApp() == nil {
		t.Error("重启中不能并发调用")
	}
	close(release)
	if err := <-result; err != nil {
		t.Fatal(err)
	}
	if s.RestartApp() == nil {
		t.Fatal("异步退出前不能再次调用")
	}
}

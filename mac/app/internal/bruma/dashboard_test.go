package bruma

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestStandaloneProjectInspectionUsesWorker(t *testing.T) {
	generation := "11111111-1111-4111-8111-111111111111"
	directory := filepath.Join("/tmp", "bruma-"+generation)
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(directory)
	listener, err := net.Listen("unix", filepath.Join(directory, "worker.sock"))
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() {
		for i, action := range []string{"inspect-project", "register-project", "confirm-project"} {
			connection, err := listener.Accept()
			if err != nil {
				return
			}
			var request map[string]any
			if json.NewDecoder(connection).Decode(&request) != nil || request["action"] != action || request["path"] != "/projects/demo" ||
				(i != 0 && request["confirmExternalOwner"] != true) || (i == 1 && request["draft"] != true) || (i == 2 && (request["revision"] != "sha" || request["repo"] != "example/demo")) {
				connection.Close()
				return
			}
			if i == 0 {
				_, _ = io.WriteString(connection, `{"ok":true,"project":{"name":"demo","path":"/projects/demo","repo":"example/demo","revision":"sha","configState":"pending-confirm","intendedIntegration":"full","pendingSummary":{"checkStages":["test"],"evaluateStage":"eval","evaluateJunit":"$OUT/eval.xml","criticalPaths":["src/**"],"confirmPaths":["db/**"],"merge":"merge","publish":"./publish.sh"}}}`)
			} else if i == 1 {
				_, _ = io.WriteString(connection, `{"ok":true,"project":{"configState":"draft"}}`)
			} else {
				_, _ = io.WriteString(connection, `{"ok":true,"project":{"configState":"approved"}}`)
			}
			connection.Close()
		}
	}()

	settingsPath := write(t, `{"repo":"/repo","worker":"worker","host":"host","log":"/log","node":"/node","mode":"standalone"}`)
	settings, err := Load(settingsPath)
	if err != nil {
		t.Fatal(err)
	}
	child := &Child{Name: "worker", Path: "/bin/sleep", Args: []string{"30"}, Log: &lockedBuffer{}}
	go child.Run()
	defer child.Stop(time.Second)
	eventually(t, "执行方启动", child.Running)
	beat := fmt.Sprintf(`{"worker":"worker","host":"host","repo":"/repo","pid":%d,"parent":%d,"instance":"one","generation":%q,"heartbeat":%d,"version":"v1","scan":{"status":"ready","registered":0},"cicd":{"reason":"总开关关闭","runnable":false}}`, child.PID(), os.Getpid(), generation, time.Now().UnixMilli())
	if err := os.WriteFile(filepath.Join(filepath.Dir(settingsPath), "worker-health.json"), []byte(beat), 0600); err != nil {
		t.Fatal(err)
	}
	service := &DashboardService{SettingsPath: settingsPath, Settings: settings, Executor: child, Visible: func(bool) bool { return true }}
	project, err := service.InspectProject("/projects/demo")
	if err != nil || project.Name != "demo" || project.Path != "/projects/demo" {
		t.Fatalf("单项目检查结果：%+v %v", project, err)
	}
	summary := project.PendingSummary
	if project.ConfigState != "pending-confirm" || project.IntendedIntegration != "full" || summary == nil || summary.EvaluateStage != "eval" || summary.EvaluateJunit != "$OUT/eval.xml" || summary.Merge != "merge" || summary.Publish != "./publish.sh" || len(summary.CriticalPaths) != 1 || len(summary.ConfirmPaths) != 1 || summary.ConfirmPaths[0] != "db/**" || len(summary.CheckStages) != 1 {
		t.Fatalf("配置摘要：%+v", project)
	}
	draft, err := service.RegisterProject(project.Path, "demo", "full", "", "", true, true)
	if err != nil || draft.ConfigState != "draft" {
		t.Fatalf("骨架：%+v %v", draft, err)
	}
	approved, err := service.ConfirmProject(project.Path, project.Revision, project.Repo, true)
	if err != nil || approved.ConfigState != "approved" {
		t.Fatalf("确认摘要版本：%+v %v", approved, err)
	}
}

func TestOpenPullRequest(t *testing.T) {
	opened := ""
	service := DashboardService{OpenURL: func(address string) error { opened = address; return nil }}
	if err := service.OpenPullRequest("https://github.com/example/bruma/pull/42"); err != nil || opened != "https://github.com/example/bruma/pull/42" {
		t.Fatalf("打开 PR：%q %v", opened, err)
	}
	for _, address := range []string{
		"http://github.com/example/bruma/pull/42",
		"https://github.com.evil.invalid/example/bruma/pull/42",
		"https://github.com/example/bruma/pull/042",
		"https://github.com/example/bruma/pull/42?redirect=example",
		"https://github.com/example/bruma/issues/42",
	} {
		if err := service.OpenPullRequest(address); err == nil {
			t.Errorf("接受了无效链接 %q", address)
		}
	}
}

func TestDashboardHiddenOrDisconnected(t *testing.T) {
	service := DashboardService{Visible: func(compact bool) bool { return compact }}
	if service.Snapshot(false) != nil {
		t.Fatal("隐藏窗口不应取数")
	}
	if d := service.Snapshot(true); d.Status.Level != Down || d.CICD != nil {
		t.Fatalf("失联状态不应提供开关：%+v", d)
	}
	if service.SetCICD(true) == nil {
		t.Fatal("失联时不应更改调度")
	}
	if _, err := service.SelectProjectDirectory(); err == nil {
		t.Fatal("失联时不应选择项目目录")
	}
}

func TestStandaloneRetryAndBackfillUseWorker(t *testing.T) {
	generation := "33333333-3333-4333-8333-333333333333"
	directory := filepath.Join("/tmp", "bruma-"+generation)
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(directory)
	listener, err := net.Listen("unix", filepath.Join(directory, "worker.sock"))
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() {
		for _, action := range []string{"retry", "backfill"} {
			connection, err := listener.Accept()
			if err != nil {
				return
			}
			var request map[string]any
			if json.NewDecoder(connection).Decode(&request) != nil || request["action"] != action || request["repo"] != "example/demo" || request["wait"] != false ||
				(action == "retry" && request["key"] != "example/demo#1:h:b") ||
				(action == "backfill" && (request["key"] != "example/demo@default:m" || request["binding"] != "receipt")) {
				connection.Close()
				return
			}
			_, _ = io.WriteString(connection, `{"ok":true,"task":{"repo":"example/demo","state":"queued"}}`)
			connection.Close()
		}
	}()
	settingsPath := write(t, `{"repo":"/repo","worker":"worker","host":"host","log":"/log","node":"/node","mode":"standalone"}`)
	settings, err := Load(settingsPath)
	if err != nil {
		t.Fatal(err)
	}
	child := &Child{Name: "worker", Path: "/bin/sleep", Args: []string{"30"}, Log: &lockedBuffer{}}
	go child.Run()
	defer child.Stop(time.Second)
	eventually(t, "执行方启动", child.Running)
	beat := fmt.Sprintf(`{"worker":"worker","host":"host","repo":"/repo","pid":%d,"parent":%d,"instance":"one","generation":%q,"heartbeat":%d,"version":"v1","scan":{"status":"ready","registered":1},"cicd":{"reason":"按项目配置运行 CI/CD","runnable":true}}`, child.PID(), os.Getpid(), generation, time.Now().UnixMilli())
	if err := os.WriteFile(filepath.Join(filepath.Dir(settingsPath), "worker-health.json"), []byte(beat), 0600); err != nil {
		t.Fatal(err)
	}
	service := &DashboardService{SettingsPath: settingsPath, Settings: settings, Executor: child, Visible: func(bool) bool { return true }}
	task, err := service.RetryTask("example/demo", "example/demo#1:h:b")
	if err != nil || task.State != "queued" {
		t.Fatalf("本机重试结果：%+v %v", task, err)
	}
	if _, err := service.ConfirmBackfill("example/demo", "example/demo@default:m", ""); err == nil {
		t.Fatal("缺少绑定仍可补发")
	}
	task, err = service.ConfirmBackfill("Example/Demo", "example/demo@default:m", "receipt")
	if err != nil || task.State != "queued" {
		t.Fatalf("本机补发结果：%+v %v", task, err)
	}
}

func TestStandaloneDecideUsesWorker(t *testing.T) {
	generation := "22222222-2222-4222-8222-222222222222"
	directory := filepath.Join("/tmp", "bruma-"+generation)
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(directory)
	listener, err := net.Listen("unix", filepath.Join(directory, "worker.sock"))
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() {
		connection, err := listener.Accept()
		if err != nil {
			return
		}
		defer connection.Close()
		var request map[string]any
		if json.NewDecoder(connection).Decode(&request) != nil || request["action"] != "decide" || request["id"] != "dec-1" || request["choice"] != "approve" {
			return
		}
		_, _ = io.WriteString(connection, `{"ok":true,"task":{"key":"example/demo#1:h:b","repo":"example/demo","kind":"pr","number":1,"state":"success","reason":"已合并"}}`)
	}()

	settingsPath := write(t, `{"repo":"/repo","worker":"worker","host":"host","log":"/log","node":"/node","mode":"standalone"}`)
	settings, err := Load(settingsPath)
	if err != nil {
		t.Fatal(err)
	}
	child := &Child{Name: "worker", Path: "/bin/sleep", Args: []string{"30"}, Log: &lockedBuffer{}}
	go child.Run()
	defer child.Stop(time.Second)
	eventually(t, "执行方启动", child.Running)
	beat := fmt.Sprintf(`{"worker":"worker","host":"host","repo":"/repo","pid":%d,"parent":%d,"instance":"one","generation":%q,"heartbeat":%d,"version":"v1","scan":{"status":"ready","registered":1},"cicd":{"reason":"按项目配置运行 CI/CD","runnable":true}}`, child.PID(), os.Getpid(), generation, time.Now().UnixMilli())
	if err := os.WriteFile(filepath.Join(filepath.Dir(settingsPath), "worker-health.json"), []byte(beat), 0600); err != nil {
		t.Fatal(err)
	}
	service := &DashboardService{SettingsPath: settingsPath, Settings: settings, Executor: child, Visible: func(bool) bool { return true }}
	if _, err := service.Decide("example/demo", "k", "dec-1", "invalid"); err == nil {
		t.Fatal("无效裁决选项应报错")
	}
	task, err := service.Decide("example/demo", "example/demo#1:h:b", "dec-1", "approve")
	if err != nil || task.State != "success" || task.Number != 1 {
		t.Fatalf("本机裁决结果：%+v %v", task, err)
	}
}

package bruma

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

func TestHubDashboard(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte("{\"version\":\"v1\",\"executors\":[{\"worker\":\"worker\",\"host\":\"desk & home\",\"version\":\"v1\"}]}"))
		case "/projects":
			if r.URL.Query().Get("host") != "desk & home" {
				t.Errorf("项目查询 host 参数：%s", r.URL.RawQuery)
			}
			_, _ = w.Write([]byte("{\"projects\":[{\"name\":\"bruma\",\"repo\":\"example/bruma\",\"path\":\"/projects/bruma\",\"description\":\"Bruma\",\"delivery\":true,\"reviewer\":{\"effort\":\"high\"}}]}"))
		case "/tickets":
			if r.URL.Query().Has("all") {
				t.Error("界面只读取中台默认提供的未结束工单")
			}
			_, _ = w.Write([]byte("{\"tickets\":[{\"id\":\"ticket_active\",\"title\":\"Fix the worker UI\",\"project\":\"bruma\",\"stage\":\"person:review\",\"report\":{\"state\":\"ready\",\"summary\":\"检查完毕\"},\"execution\":{\"host\":\"desk & home\",\"agent\":\"codex\"},\"attention\":{\"question\":\"旧问题\"},\"pr\":\"https://github.com/example/bruma/pull/42\"},{\"id\":\"ticket_other_host\",\"title\":\"Another host\",\"execution\":{\"host\":\"other\"}}]}"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	service := &DashboardService{Visible: func(bool) bool { return true }, Settings: Settings{Mode: "hub", Hub: server.URL, Worker: "worker", Host: "desk & home"}}
	snapshot := service.Snapshot(false)
	if snapshot.Status.Level != Up || len(snapshot.Projects) != 1 || !snapshot.Projects[0].Registered || !snapshot.Projects[0].Delivery || snapshot.Projects[0].Reviewer == nil {
		t.Fatalf("中台项目和执行方状态：%+v", snapshot)
	}
	if len(snapshot.Tasks) != 1 {
		t.Fatalf("只展示分配给本机的工单：%+v", snapshot.Tasks)
	}
	want := DashboardTask{Kind: "codex", Title: "Fix the worker UI", Project: "bruma", State: "review", Reason: "检查完毕", URL: "https://github.com/example/bruma/pull/42"}
	if !reflect.DeepEqual(snapshot.Tasks[0], want) {
		t.Fatalf("工单状态映射：got %+v, want %+v", snapshot.Tasks[0], want)
	}
}

func TestDashboardUsesOnlyCurrentAnswerAndMapsProjectName(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/projects":
			_, _ = w.Write([]byte(`{"projects":[{"name":"bruma","repo":"example/bruma"}]}`))
		case "/tickets":
			_, _ = w.Write([]byte(`{"tickets":[{"id":"ticket_old","title":"Old answer","stage":"person:review","attention":{"question":"Old question"},"execution":{"host":"desk"}},{"id":"ticket_waiting","title":"Current answer","stage":"person:answer","attention":{"question":"Current question"},"execution":{"host":"desk"}}]}`))
		default:
			_, _ = w.Write([]byte(`{"version":"v1","executors":[{"worker":"worker","host":"desk","version":"v1"}]}`))
		}
	}))
	defer server.Close()
	service := DashboardService{Visible: func(bool) bool { return true }, Settings: Settings{Mode: "hub", Hub: server.URL, Worker: "worker", Host: "desk"}}
	got := service.Snapshot(true)
	if len(got.Tasks) != 2 || got.Tasks[0].State != "review" || got.Tasks[0].Reason != "" || got.Tasks[1].State != "answer" || got.Tasks[1].Reason != "Current question" || got.Projects[0].Name != "bruma" {
		t.Fatalf("当前阶段映射：%+v", got)
	}
}

func TestStandaloneProjectDirectorySelectionRequiresStandaloneMode(t *testing.T) {
	service := &DashboardService{Settings: Settings{Mode: "hub"}}
	if _, err := service.SelectProjectDirectory(); err == nil || err.Error() != "中台模式不能登记本机项目" {
		t.Fatalf("中台模式必须阻止本机登记：%v", err)
	}
}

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
				_, _ = io.WriteString(connection, `{"ok":true,"project":{"name":"demo","path":"/projects/demo","repo":"example/demo","revision":"sha","configState":"pending-confirm","intendedIntegration":"full","pendingSummary":{"checkStages":["test"],"evaluateStage":"eval","evaluateJunit":"$OUT/eval.xml","criticalPaths":["src/**"],"confirmPaths":["db/**"],"merge":"merge","publish":"./deploy.sh"}}}`)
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
	service := &DashboardService{SettingsPath: settingsPath, Settings: settings, Children: []*Child{child}, Visible: func(bool) bool { return true }}
	project, err := service.InspectProject("/projects/demo")
	if err != nil || project.Name != "demo" || project.Path != "/projects/demo" {
		t.Fatalf("单项目检查结果：%+v %v", project, err)
	}
	summary := project.PendingSummary
	if project.ConfigState != "pending-confirm" || project.IntendedIntegration != "full" || summary == nil || summary.EvaluateStage != "eval" || summary.EvaluateJunit != "$OUT/eval.xml" || summary.Merge != "merge" || summary.Publish != "./deploy.sh" || len(summary.CriticalPaths) != 1 || len(summary.ConfirmPaths) != 1 || summary.ConfirmPaths[0] != "db/**" || len(summary.CheckStages) != 1 {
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
	service := DashboardService{Settings: Settings{Mode: "standalone"}, Visible: func(compact bool) bool { return compact }}
	if service.Snapshot(false) != nil {
		t.Fatal("隐藏窗口不应取数")
	}
	if d := service.Snapshot(true); d.Status.Level != Down || d.CICD != nil {
		t.Fatalf("失联状态不应提供开关：%+v", d)
	}
	if service.SetCICD(true) == nil {
		t.Fatal("失联时不应更改调度")
	}
}

func TestStandaloneDecideUsesWorker(t *testing.T) {
	hub := &DashboardService{Settings: Settings{Mode: "hub"}}
	if _, err := hub.Decide("example/demo", "k", "id-1", "approve"); err == nil || err.Error() != "中台模式不能在本机裁决任务" {
		t.Fatalf("中台模式应拒绝本机裁决：%v", err)
	}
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
	service := &DashboardService{SettingsPath: settingsPath, Settings: settings, Children: []*Child{child}, Visible: func(bool) bool { return true }}
	if _, err := service.Decide("example/demo", "k", "dec-1", "invalid"); err == nil {
		t.Fatal("无效裁决选项应报错")
	}
	task, err := service.Decide("example/demo", "example/demo#1:h:b", "dec-1", "approve")
	if err != nil || task.State != "success" || task.Number != 1 {
		t.Fatalf("本机裁决结果：%+v %v", task, err)
	}
}

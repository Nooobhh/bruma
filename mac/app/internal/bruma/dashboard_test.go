package bruma

import (
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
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
			_, _ = w.Write([]byte("{\"projects\":[{\"name\":\"bruma\",\"repo\":\"Nooobhh/bruma\",\"path\":\"/projects/bruma\",\"description\":\"Bruma\",\"delivery\":true,\"reviewer\":{\"effort\":\"high\"}}]}"))
		case "/tickets":
			if r.URL.Query().Has("all") {
				t.Error("界面只读取中台默认提供的未结束工单")
			}
			_, _ = w.Write([]byte("{\"tickets\":[{\"id\":\"ticket_active\",\"title\":\"Fix the worker UI\",\"project\":\"bruma\",\"stage\":\"person:review\",\"report\":{\"state\":\"ready\",\"summary\":\"检查完毕\"},\"execution\":{\"host\":\"desk & home\",\"agent\":\"codex\"},\"attention\":{\"question\":\"旧问题\"},\"pr\":\"https://github.com/Nooobhh/bruma/pull/42\"},{\"id\":\"ticket_other_host\",\"title\":\"Another host\",\"execution\":{\"host\":\"other\"}}]}"))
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
	want := DashboardTask{Kind: "codex", Title: "Fix the worker UI", Project: "bruma", State: "review", Reason: "检查完毕", URL: "https://github.com/Nooobhh/bruma/pull/42"}
	if !reflect.DeepEqual(snapshot.Tasks[0], want) {
		t.Fatalf("工单状态映射：got %+v, want %+v", snapshot.Tasks[0], want)
	}
}

func TestDashboardUsesOnlyCurrentAnswerAndMapsProjectName(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/projects":
			_, _ = w.Write([]byte(`{"projects":[{"name":"bruma","repo":"Nooobhh/bruma"}]}`))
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

func TestOpenPullRequest(t *testing.T) {
	opened := ""
	service := DashboardService{OpenURL: func(address string) error { opened = address; return nil }}
	if err := service.OpenPullRequest("https://github.com/Nooobhh/bruma/pull/42"); err != nil || opened != "https://github.com/Nooobhh/bruma/pull/42" {
		t.Fatalf("打开 PR：%q %v", opened, err)
	}
	for _, address := range []string{
		"http://github.com/Nooobhh/bruma/pull/42",
		"https://github.com.evil.invalid/Nooobhh/bruma/pull/42",
		"https://github.com/Nooobhh/bruma/pull/042",
		"https://github.com/Nooobhh/bruma/pull/42?redirect=example",
		"https://github.com/Nooobhh/bruma/issues/42",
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

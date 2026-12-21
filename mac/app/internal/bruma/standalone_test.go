package bruma

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestStandalone(t *testing.T) {
	base := `"repo":"/r","worker":"w","host":"h","log":"/l","node":"/n"`
	if _, err := Load(write(t, `{`+base+`}`)); err == nil {
		t.Fatal("旧配置缺 hub 不能默认连中台或切模式")
	}
	if _, err := Load(write(t, `{`+base+`,"mode":"x","hub":"h"}`)); err == nil {
		t.Fatal("不接受未知模式")
	}
	path := write(t, `{`+base+`,"mode":"standalone"}`)
	s, err := Load(path)
	if err != nil || s.Mode != "standalone" || s.Tunnel != nil {
		t.Fatalf("不需要 hub：%+v %v", s, err)
	}
	old := `,"hub":"h","tunnel":{"host":"test","local":1,"remote":2}`
	legacy, err := Load(write(t, `{`+base+old+`}`))
	if err != nil || legacy.Mode != "hub" || legacy.Tunnel == nil {
		t.Fatal("旧安装仍起通道")
	}
	for _, loaded := range []Settings{legacy, s} {
		if err := loaded.RecordMode(filepath.Dir(path)); err != nil {
			t.Fatal(err)
		}
		data, err := os.ReadFile(filepath.Join(filepath.Dir(path), "app-mode.json"))
		var actual struct {
			PID  int
			Mode string
		}
		if err != nil || json.Unmarshal(data, &actual) != nil || actual.PID != os.Getpid() || actual.Mode != loaded.Mode {
			t.Fatalf("应用启动模式与进程不符：%s，%v", data, err)
		}
	}
	withOld, err := Load(write(t, `{`+base+`,"mode":"standalone"`+old+`}`))
	if err != nil || withOld.Tunnel != nil || withOld.Hub != "" {
		t.Fatalf("独立守护不能沿用旧通道：%+v %v", withOld, err)
	}

	trap := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { t.Errorf("不应请求 %s", r.URL) }))
	defer trap.Close()
	s.Hub = trap.URL
	child := &Child{Name: "执行方", Path: "/bin/sleep", Args: []string{"30"}, Log: &lockedBuffer{}}
	go child.Run()
	defer child.Stop(time.Second)
	eventually(t, "假执行方起来", child.Running)
	probe := func() (Status, string) { return Probe(path, s, []*Child{child}) }
	if got, _ := probe(); got.Level != Down {
		t.Fatal("进程起来但没心跳")
	}
	runnable := false
	beat := func(pid int, at time.Time) {
		data := fmt.Sprintf(`{"worker":"w","host":"h","repo":"/r","pid":%d,"parent":%d,"instance":"one","generation":"g","heartbeat":%d,"version":"v1","scan":{"status":"ready","registered":2},"cicd":{"reason":"未接入调度","runnable":%t}}`, pid, os.Getpid(), at.UnixMilli(), runnable)
		if err := os.WriteFile(filepath.Join(filepath.Dir(path), "worker-health.json"), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	beat(os.Getpid(), time.Now())
	if got, _ := probe(); got.Level != Down {
		t.Fatal("不是守护的进程")
	}
	beat(child.PID(), time.Now().Add(-time.Minute))
	if got, _ := probe(); got.Level != Down {
		t.Fatal("旧心跳不能算在线")
	}
	beat(child.PID(), time.Now())
	if got, line := probe(); got.Level != Waiting || got.Executor != "v1" || !strings.Contains(got.Text, "已登记 2 个项目") || !strings.Contains(line, "未接入调度") {
		t.Fatalf("%+v %s", got, line)
	}
	runnable = true
	beat(child.PID(), time.Now())
	if got, _ := probe(); got.Level != Up || got.generation != "g" {
		t.Fatalf("独立 CI 在线：%+v", got)
	}
}

package bruma

import (
	"bytes"
	"context"
	"fmt"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func write(t *testing.T, body string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "executor.json")
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestLoad(t *testing.T) {
	full := `{"repo":"/r","hub":"http://127.0.0.1:4517","worker":"mac-1","host":"mac","log":"/l","node":"/n","workRoot":"/w","tunnel":{"host":"hub-host","local":4517,"remote":4517},"evaluationBox":"4c8g","confirmPaths":["db/**"],"evaluate":[{"env":"JEV","model":"judge-v1","reasoning":true}]}`
	settings, err := Load(write(t, full))
	if err != nil || settings.Worker != "mac-1" || settings.Tunnel == nil || settings.Tunnel.Host != "hub-host" || settings.EvaluationBox != "4c8g" || len(settings.ConfirmPaths) != 1 || len(settings.Evaluate) != 1 || settings.Evaluate[0].Model != "judge-v1" || !settings.Evaluate[0].Reasoning {
		t.Fatalf("完整的设置读错了：%+v %v", settings, err)
	}
	if settings, err := Load(write(t, `{"repo":"/r","hub":"h","worker":"w","host":"h","log":"/l","node":"/n"}`)); err != nil || settings.Tunnel != nil {
		t.Fatalf("没写 tunnel 是中台在本机，不起通道：%+v %v", settings, err)
	}
	if _, err := Load(write(t, `{"repo":"/r","hub":"h","worker":"w","host":"h","log":"/l"}`)); err == nil || !strings.Contains(err.Error(), "node") {
		t.Fatalf("缺 node 要报出来：%v", err)
	}
	if _, err := Load(write(t, `{"repo":"/r","hub":"h","worker":"w","host":"h","log":"/l","node":"/n","tunnel":{"host":"hub-host"}}`)); err == nil {
		t.Fatal("tunnel 缺端口要报错")
	}
	if _, err := Load(write(t, `{`)); err == nil {
		t.Fatal("坏的 JSON 要报错")
	}
}

func TestTunnelArgs(t *testing.T) {
	want := []string{"-N", "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
		"-L", "127.0.0.1:4517:127.0.0.1:4518", "hub-host"}
	if got := (Tunnel{Host: "hub-host", Local: 4517, Remote: 4518}).Args(); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v", got)
	}
}

// lockedBuffer：子进程和守护记录会同时写。
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}
func (b *lockedBuffer) String() string { b.mu.Lock(); defer b.mu.Unlock(); return b.buf.String() }

func eventually(t *testing.T, what string, check func() bool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if check() {
			return
		}
	}
	t.Fatalf("等不到：%s", what)
}

func TestChildRestartsAfterExit(t *testing.T) {
	marks := filepath.Join(t.TempDir(), "marks")
	log := &lockedBuffer{}
	child := &Child{Name: "测试", Path: "/bin/sh", Args: []string{"-c", fmt.Sprintf("echo x >> %s", marks)}, Log: log, Wait: 10 * time.Millisecond}
	done := make(chan struct{})
	go func() { child.Run(); close(done) }()
	eventually(t, "退出后重起了两次", func() bool { raw, _ := os.ReadFile(marks); return strings.Count(string(raw), "x") >= 3 })
	child.Stop(time.Second)
	<-done
	if !strings.Contains(log.String(), "测试：退出了") {
		t.Fatalf("重起要记下来：%q", log.String())
	}
}

func TestChildStop(t *testing.T) {
	// 收到 SIGTERM 就退的：Stop 等它退完，之后不再重起。
	child := &Child{Name: "测试", Path: "/bin/sh", Args: []string{"-c", "trap 'exit 0' TERM; while :; do sleep 0.05; done"}, Log: &lockedBuffer{}, Wait: 10 * time.Millisecond}
	done := make(chan struct{})
	go func() { child.Run(); close(done) }()
	eventually(t, "起来了", child.Running)
	started := time.Now()
	child.Stop(5 * time.Second)
	<-done
	if child.Running() || time.Since(started) > 2*time.Second {
		t.Fatalf("SIGTERM 就该退：%v", time.Since(started))
	}
	// 不理 SIGTERM 的：等满 grace 就杀掉。
	ready := filepath.Join(t.TempDir(), "ready")
	stubborn := &Child{Name: "测试", Path: "/bin/sh", Args: []string{"-c", fmt.Sprintf("trap '' TERM; touch %s; while :; do sleep 0.05; done", ready)}, Log: &lockedBuffer{}}
	done = make(chan struct{})
	go func() { stubborn.Run(); close(done) }()
	eventually(t, "装好了 trap", func() bool { _, err := os.Stat(ready); return err == nil })
	stopped := make(chan struct{})
	go func() { stubborn.Stop(200 * time.Millisecond); <-done; close(stopped) }()
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("不理 SIGTERM 的，等满 grace 要杀掉")
	}
	if stubborn.Running() {
		t.Fatal("不理 SIGTERM 的要杀掉")
	}
}

func TestFetchAndJudge(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"ok":true,"version":"abc1234def","executors":[{"worker":"mac-1","host":"other","version":"old"},{"worker":"mac-1","host":"mac","version":"abc1234def"}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	health, err := Fetch(context.Background(), server.URL)
	if status := Judge(health, err, "mac-1", "mac"); status.Level != Up || status.Executor != "abc1234def" || status.Hub != "abc1234def" {
		t.Fatalf("执行方在线：%+v %v", status, err)
	}
	if status := Judge(health, err, "mac-1", "elsewhere"); status.Level != Waiting {
		t.Fatalf("只认名字和机器都对得上的执行方：%+v", status)
	}
	if _, err := Fetch(context.Background(), server.URL+"/missing"); err == nil {
		t.Fatal("不是 200 要报错")
	}
	closed := httptest.NewServer(http.NotFoundHandler())
	closed.Close()
	health, err = Fetch(context.Background(), closed.URL)
	if status := Judge(health, err, "mac-1", "mac"); status.Level != Down {
		t.Fatalf("连不上中台：%+v", status)
	}
}

func TestTrayIcon(t *testing.T) {
	img, err := png.Decode(bytes.NewReader(TrayIcon))
	if err != nil {
		t.Fatal(err)
	}
	// 模板只使用透明度，白底会把整块方形都染成菜单栏文字色。
	var solid, clear int
	bounds := img.Bounds()
	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			_, _, _, alpha := img.At(x, y).RGBA()
			switch alpha {
			case 0:
				clear++
			case 0xffff:
				solid++
			}
		}
	}
	if solid == 0 || clear < bounds.Dx()*bounds.Dy()/2 {
		t.Fatalf("菜单栏图标应有实心雁群和透明背景，实心 %d 像素，透明 %d 像素", solid, clear)
	}
}

func TestChildSignalAndExited(t *testing.T) {
	// 收到 SIGHUP 记一笔接着跑（执行方在进程里换代码）；每次退出后、重起前调 Exited。
	dir := t.TempDir()
	marks, ready := filepath.Join(dir, "marks"), filepath.Join(dir, "ready")
	exited := make(chan struct{})
	var once sync.Once
	child := &Child{Name: "测试", Path: "/bin/sh", Args: []string{"-c", fmt.Sprintf("trap 'echo hup >> %s; exit 0' HUP; touch %s; while :; do sleep 0.05; done", marks, ready)},
		Log: &lockedBuffer{}, Wait: time.Hour, Exited: func() { once.Do(func() { close(exited) }) }}
	child.Signal(syscall.SIGHUP) // 还没起：不发、不出错
	done := make(chan struct{})
	go func() { child.Run(); close(done) }()
	// 等它装好 trap 再发：刚起来还没装上时，SIGHUP 按默认动作直接把它杀了。
	eventually(t, "装好了 trap", func() bool { _, err := os.Stat(ready); return err == nil })
	child.Signal(syscall.SIGHUP)
	select {
	case <-exited:
	case <-time.After(5 * time.Second):
		child.Stop(time.Second)
		t.Fatal("SIGHUP 要转到子进程，它退出后要调 Exited")
	}
	if raw, _ := os.ReadFile(marks); string(raw) != "hup\n" {
		t.Fatalf("SIGHUP 要转到子进程：%q", raw)
	}
	child.Stop(time.Second)
	<-done
}

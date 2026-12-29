package bruma

import (
	"bytes"
	"fmt"
	"image/png"
	"os"
	"os/signal"
	"path/filepath"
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
	full := `{"repo":"/r","mode":"standalone","worker":"w","host":"h","log":"/l","node":"/n","evaluate":[{"env":"MODEL_KEY","model":"judge-v1","reasoning":true}]}`
	settings, err := Load(write(t, full))
	if err != nil || settings.Worker != "w" || len(settings.Evaluate) != 1 || settings.Evaluate[0].Model != "judge-v1" || !settings.Evaluate[0].Reasoning {
		t.Fatalf("完整的设置读错了：%+v %v", settings, err)
	}
	if _, err := Load(write(t, `{"repo":"/r","mode":"standalone","worker":"w","host":"h","log":"/l"}`)); err == nil || !strings.Contains(err.Error(), "node") {
		t.Fatalf("缺 node 要报出来：%v", err)
	}
	if _, err := Load(write(t, `{`)); err == nil {
		t.Fatal("坏的 JSON 要报错")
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

func runChild(t *testing.T, child *Child) {
	t.Helper()
	done := make(chan struct{})
	go func() { child.Run(); close(done) }()
	t.Cleanup(func() {
		pid := child.PID()
		child.Stop(0)
		<-done
		if pid > 0 {
			assertReaped(t, pid)
		}
	})
}

func TestChildRestartsAfterExit(t *testing.T) {
	marks := filepath.Join(t.TempDir(), "marks")
	log := &lockedBuffer{}
	child := &Child{Name: "测试", Path: "/bin/sh", Args: []string{"-c", `echo x >> "$1"`, "sh", marks}, Log: log, Wait: 10 * time.Millisecond}
	runChild(t, child)
	eventually(t, "退出后重起了两次", func() bool { raw, _ := os.ReadFile(marks); return strings.Count(string(raw), "x") >= 3 })
	child.Stop(time.Second)
	if !strings.Contains(log.String(), "测试：退出了") {
		t.Fatalf("重起要记下来：%q", log.String())
	}
}

// 用一个有时限的进程接信号，不派生需要额外回收的孙进程。
func TestChildHelper(t *testing.T) {
	action := os.Getenv("BRUMA_TEST_CHILD")
	if action == "" {
		return
	}
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGTERM, syscall.SIGHUP)
	if action == "ignore" {
		signal.Ignore(syscall.SIGTERM)
	}
	fmt.Println("ready")
	select {
	case sig := <-signals:
		fmt.Println(sig)
	case <-time.After(15 * time.Second):
		t.Fatal("等待信号超时")
	}
}

func assertReaped(t *testing.T, pid int) {
	t.Helper()
	if err := syscall.Kill(pid, 0); err != syscall.ESRCH {
		t.Errorf("子进程 %d 没有回收：%v", pid, err)
	}
}

func signalChild(t *testing.T, action string, exited func()) (*Child, *lockedBuffer, int) {
	t.Helper()
	log := &lockedBuffer{}
	child := &Child{Name: "测试", Path: os.Args[0], Args: []string{"-test.run=^TestChildHelper$"}, Env: []string{"BRUMA_TEST_CHILD=" + action}, Log: log, Wait: time.Hour, Exited: exited}
	child.Signal(syscall.SIGHUP) // 还没起：不发、不出错
	runChild(t, child)
	eventually(t, "装好信号处理", func() bool { return strings.Contains(log.String(), "ready") })
	pid := child.PID()
	if pid <= 0 {
		t.Fatal("子进程提前退出")
	}
	return child, log, pid
}

func TestChildStop(t *testing.T) {
	child, log, pid := signalChild(t, "term", nil)
	child.Stop(5 * time.Second)
	assertReaped(t, pid)
	if child.Running() || !strings.Contains(log.String(), syscall.SIGTERM.String()) {
		t.Fatalf("子进程应收到 SIGTERM 后正常退出：%s", log.String())
	}
	stubborn, _, stubbornPID := signalChild(t, "ignore", nil)
	const grace = 200 * time.Millisecond
	started := time.Now()
	stubborn.Stop(grace)
	assertReaped(t, stubbornPID)
	if elapsed := time.Since(started); stubborn.Running() || elapsed < grace || elapsed > 5*time.Second {
		t.Fatalf("忽略 SIGTERM 时应等满宽限期后杀掉子进程：%s", elapsed)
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
	exited := make(chan struct{})
	child, log, pid := signalChild(t, "hup", func() { close(exited) })
	child.Signal(syscall.SIGHUP)
	select {
	case <-exited:
	case <-time.After(5 * time.Second):
		t.Fatal("SIGHUP 要转到子进程，它退出后要调 Exited")
	}
	assertReaped(t, pid)
	if child.Running() || !strings.Contains(log.String(), syscall.SIGHUP.String()) {
		t.Fatalf("子进程未收到 SIGHUP 或尚未退出：%s", log.String())
	}
}

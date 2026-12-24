package bruma

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"
)

// quick：子进程起来不到这么久就退了（连不上、端口被占），重起前多等一倍，免得刷屏。
const quick = 5 * time.Second

// Child 守着一个子进程：退出了就等一会儿重起，直到 Stop。
// 子进程和 Bruma.app 在同一个进程组：Bruma.app 不管怎么退出，launchd 都会把这一组剩下的进程收掉，不留没人管的执行方。
type Child struct {
	Name  string
	Path  string
	Args  []string
	Env   []string  // 空着就继承 Bruma.app 的
	Input []byte    // 每次重起都从头传入启动配置，不用命令行或环境变量带密钥
	Log   io.Writer // 子进程的输出和守护记录
	Wait  time.Duration
	// Exited 在子进程每次退出后、重起之前调用。
	Exited func()

	mu      sync.Mutex
	cmd     *exec.Cmd
	exited  chan struct{}
	quit    chan struct{}
	stopped bool
}

// Running：子进程这会儿在不在跑。
func (c *Child) Running() bool { return c.PID() != 0 }

func (c *Child) PID() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.cmd == nil {
		return 0
	}
	return c.cmd.Process.Pid
}

func (c *Child) logf(format string, args ...any) {
	fmt.Fprintf(c.Log, "%s %s："+format+"\n", append([]any{time.Now().Format(time.RFC3339), c.Name}, args...)...)
}

// Run 起子进程并一直守着，Stop 之后返回。
func (c *Child) Run() {
	c.mu.Lock()
	if c.quit == nil {
		c.quit = make(chan struct{})
	}
	quit := c.quit
	c.mu.Unlock()
	for {
		c.mu.Lock()
		if c.stopped {
			c.mu.Unlock()
			return
		}
		cmd := exec.Command(c.Path, c.Args...)
		cmd.Env, cmd.Stdout, cmd.Stderr = c.Env, c.Log, c.Log
		if c.Input != nil {
			cmd.Stdin = bytes.NewReader(c.Input)
		}
		started := time.Now()
		err := cmd.Start()
		exited := make(chan struct{})
		if err == nil {
			c.cmd, c.exited = cmd, exited
		}
		c.mu.Unlock()
		if err == nil {
			err = cmd.Wait()
			c.mu.Lock()
			c.cmd = nil
			c.mu.Unlock()
			close(exited)
		}
		wait := c.Wait
		if wait == 0 {
			wait = 5 * time.Second
		}
		if c.Exited != nil {
			c.Exited()
		}
		if time.Since(started) < quick {
			wait *= 2
		}
		select {
		case <-quit:
			return
		default:
		}
		c.logf("退出了（%v），%s后重起", err, wait)
		select {
		case <-quit:
			return
		case <-time.After(wait):
		}
	}
}

// Signal 给正在跑的子进程发信号；没在跑（正在重起）就不发，重起的会读到新的代码和设置。
func (c *Child) Signal(sig os.Signal) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.cmd != nil {
		_ = c.cmd.Process.Signal(sig)
	}
}

// Stop 不再重起；子进程在跑的话先发 SIGTERM，grace 之内没退就杀掉。
func (c *Child) Stop(grace time.Duration) {
	c.mu.Lock()
	if c.stopped {
		c.mu.Unlock()
		return
	}
	c.stopped = true
	if c.quit == nil {
		c.quit = make(chan struct{})
	}
	close(c.quit)
	cmd, exited := c.cmd, c.exited
	c.mu.Unlock()
	if cmd == nil {
		return
	}
	_ = cmd.Process.Signal(syscall.SIGTERM)
	select {
	case <-exited:
	case <-time.After(grace):
		_ = cmd.Process.Kill()
		<-exited
	}
}

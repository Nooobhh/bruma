// Bruma.app：bruma 在 Mac 上的执行方应用，只有菜单栏图标和它的菜单。
// 它守着两个子进程：SSH 通道（本机端口转到中台）和执行方（node bin/executor.mjs），退出了就重起；
// 每 10 秒问一次中台的 /health，圆点绿=执行方在线、黄=中台通但执行方没连上、红=连不上中台。
// 由 LaunchAgent io.github.nooobhh.bruma 起：登录就起，崩了 launchd 拉起；菜单里点“退出”不拉起。安装见 `bruma app install`。
package main

import (
	"context"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"

	"bruma/internal/bruma"
)

const label = "io.github.nooobhh.bruma"

func main() {
	// --check：发布换上新构建的 Bruma.app 之前先跑一次（bruma app install），起应用、画一次菜单栏就退出；不起子进程，不写 app.log。
	check := len(os.Args) > 1 && os.Args[1] == "--check"
	home, _ := os.UserHomeDir()
	share := filepath.Join(home, ".local", "share", "bruma")
	_ = os.MkdirAll(share, 0o755)
	var out io.Writer = os.Stderr
	if !check {
		if file, err := os.OpenFile(filepath.Join(share, "app.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644); err == nil {
			out = file
		}
	}
	logger := log.New(out, "", log.LstdFlags)
	// 只由 launchd 起（LaunchAgent io.github.nooobhh.bruma，它起的进程 XPC_SERVICE_NAME 是这个标签）：从 Finder、终端直接打开的，交给 launchd 起它管的那个，自己退出。
	// 这样跑着的 Bruma.app 只有 launchd 那一个：两个 Bruma.app 会起两个同名的执行方抢活，app install、remove 也只认 launchd 的。
	if !check && os.Getenv("XPC_SERVICE_NAME") != label {
		err := exec.Command("/bin/launchctl", "kickstart", fmt.Sprintf("gui/%d/%s", os.Getuid(), label)).Run()
		logger.Printf("不是 launchd 起的，交给 launchd 起（%v）", err)
		return
	}
	path := filepath.Join(share, "executor.json")
	settings, problem := bruma.Load(path)

	var children []*bruma.Child
	if problem == nil && !check {
		if settings.Tunnel != nil {
			children = append(children, &bruma.Child{Name: "通道", Path: "/usr/bin/ssh", Args: settings.Tunnel.Args(), Log: out})
		}
		executor := &bruma.Child{Name: "执行方", Path: settings.Node, Args: []string{filepath.Join(settings.Repo, "bin", "executor.mjs"), "--settings", path}, Log: out}
		// 发布换了 Bruma.app（bruma app install）：等执行方退出（换过代码、手上的活都完了）再退出，由 launchd 用新的重起，不打断手上的活。
		exe, _ := os.Executable()
		born, _ := os.Stat(exe)
		executor.Exited = func() {
			if now, err := os.Stat(exe); born == nil || (err == nil && os.SameFile(born, now)) {
				return
			}
			logger.Print("Bruma.app 换了新版本，退出由 launchd 用新的重起")
			for _, child := range children {
				child.Stop(10 * time.Second)
			}
			os.Exit(75)
		}
		children = append(children, executor)
	} else if problem != nil {
		logger.Printf("设置读不到，不起通道和执行方：%v", problem)
	}

	app := application.New(application.Options{
		Name: "Bruma",
		Mac:  application.MacOptions{ActivationPolicy: application.ActivationPolicyAccessory},
		OnShutdown: func() {
			// 先停执行方：它收到 SIGTERM 会等手上排着的事最多 5 秒。
			for i := len(children) - 1; i >= 0; i-- {
				children[i].Stop(10 * time.Second)
			}
			logger.Print("Bruma.app 退出")
		},
	})

	tray := app.SystemTray.New()
	menu := app.NewMenu()
	headline := menu.Add("正在连中台…").SetEnabled(false)
	detail := menu.Add("").SetEnabled(false)
	menu.AddSeparator()
	menu.Add("打开执行方日志").OnClick(func(*application.Context) {
		if problem == nil {
			_ = exec.Command("/usr/bin/open", "-a", "Console", settings.Log).Start()
		}
	})
	menu.Add("打开 Bruma 日志").OnClick(func(*application.Context) {
		_ = exec.Command("/usr/bin/open", "-a", "Console", filepath.Join(share, "app.log")).Start()
	})
	menu.AddSeparator()
	menu.Add("退出 Bruma").OnClick(func(*application.Context) { app.Quit() })
	tray.SetMenu(menu)
	tray.SetIcon(bruma.Dot(bruma.Waiting))

	last := ""
	show := func(status bruma.Status, line string) {
		application.InvokeSync(func() {
			tray.SetIcon(bruma.Dot(status.Level))
			tray.SetTooltip("Bruma：" + status.Text)
			headline.SetLabel(status.Text)
			detail.SetLabel(line)
			menu.Update()
		})
		// 状态变了记一笔：执行方什么时候掉的、什么时候回来的，事后查得到。
		if now := status.Text + "：" + line; now != last {
			last = now
			logger.Print(now)
		}
	}
	for _, child := range children {
		go child.Run()
	}
	// 菜单栏要等应用起来才能画（之前 InvokeSync 会空指针）；回调在主线程上，画的事放到 goroutine 里，免得等自己。
	app.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(*application.ApplicationEvent) {
		switch {
		case check:
			go func() { show(bruma.Status{Level: bruma.Waiting, Text: "自检"}, ""); app.Quit() }()
		case problem != nil:
			go show(bruma.Status{Level: bruma.Down, Text: "设置读不到"}, problem.Error())
		default:
			go watch(settings, children, show)
		}
	})
	// launchd 停 Bruma.app（注销、重启它）发 SIGTERM：Wails 在 Mac 上不接，自己接住走正常退出，先让执行方停下。
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT)
	go func() { <-signals; app.Quit() }()
	// 发布（bruma app install）发 SIGHUP：转给执行方，它在进程里换上新代码（bin/executor.mjs）。
	reload := make(chan os.Signal, 1)
	signal.Notify(reload, syscall.SIGHUP)
	go func() {
		for range reload {
			logger.Print("收到 SIGHUP，让执行方换上新代码")
			for _, child := range children {
				if child.Name == "执行方" {
					child.Signal(syscall.SIGHUP)
				}
			}
		}
	}()
	logger.Print("Bruma.app 启动")
	if err := app.Run(); err != nil {
		logger.Fatal(err)
	}
}

// watch 每 10 秒问一次中台，把状态画到菜单栏上。
func watch(settings bruma.Settings, children []*bruma.Child, show func(bruma.Status, string)) {
	short := func(version string) string {
		if len(version) > 7 {
			return version[:7]
		}
		return version
	}
	for {
		health, err := bruma.Fetch(context.Background(), settings.Hub)
		status := bruma.Judge(health, err, settings.Worker, settings.Host)
		line := ""
		switch status.Level {
		case bruma.Up:
			line = fmt.Sprintf("%s@%s · 版本 %s", settings.Worker, settings.Host, short(status.Executor))
		case bruma.Waiting:
			line = fmt.Sprintf("中台 %s 在线，%s@%s 还没连上", short(status.Hub), settings.Worker, settings.Host)
		case bruma.Down:
			for _, child := range children {
				if child.Name == "通道" && !child.Running() {
					line = "通道断了，正在重连"
				}
			}
			if line == "" {
				line = fmt.Sprintf("%s 没回话", settings.Hub)
			}
		}
		show(status, line)
		time.Sleep(10 * time.Second)
	}
}

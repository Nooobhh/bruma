// Bruma.app：bruma 在 Mac 上的 Worker 应用，驻留菜单栏并提供工作台窗口。
// 守着执行方和可选的中台通道；每 10 秒查本机心跳或中台 /health。
// 由 LaunchAgent io.github.nooobhh.bruma 起：登录就起，崩了 launchd 拉起；菜单里点“退出”不拉起。安装见 `bruma app install`。
package main

import (
	"embed"
	"fmt"
	"io"
	"io/fs"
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

//go:embed frontend/*
var frontend embed.FS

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
	if problem == nil && !check {
		problem = settings.RecordMode(share)
	}

	models := bruma.ModelConfig{
		Store:   bruma.FileSecretStore{Path: filepath.Join(share, "secrets.json")},
		EnvFile: filepath.Join(home, ".config", "bruma", "jev.env"), Lookup: os.Getenv,
	}
	runtimeModels := models
	if settings.Mode == "standalone" {
		// 文件密钥由执行方每次评估时读取，不能把可能被删除的旧密钥当作环境兜底。
		runtimeModels.Store = nil
	}
	var input []byte
	var env []string
	if problem == nil && !check {
		input, env, problem = runtimeModels.RuntimeInput(settings, os.Environ())
	}
	var children []*bruma.Child
	stopChildren := func() {
		for i := len(children) - 1; i >= 0; i-- {
			children[i].Stop(10 * time.Second)
		}
	}
	if problem == nil && !check {
		if settings.Tunnel != nil {
			children = append(children, &bruma.Child{Name: "通道", Path: "/usr/bin/ssh", Args: settings.Tunnel.Args(), Log: out})
		}
		executor := &bruma.Child{Name: "执行方", Path: settings.Node, Args: []string{filepath.Join(settings.Repo, "bin", "executor.mjs"), "--settings", path}, Log: out,
			Env: env, Input: input}
		// 发布换了 Bruma.app（bruma app install）：等执行方退出（换过代码、手上的活都完了）再退出，由 launchd 用新的重起，不打断手上的活。
		exe, _ := os.Executable()
		born, _ := os.Stat(exe)
		executor.Exited = func() {
			if now, err := os.Stat(exe); born == nil || (err == nil && os.SameFile(born, now)) {
				if settings.Mode == "standalone" {
					// 只在身份不变时刷新启动输入，不能提前切换运行模式或 Worker。
					latest, err := bruma.Load(path)
					if err != nil {
						logger.Printf("重读设置失败，沿用上次的启动输入：%v", err)
					} else if latest.Mode == settings.Mode && latest.Worker == settings.Worker && latest.Host == settings.Host {
						if nextInput, nextEnv, err := runtimeModels.RuntimeInput(latest, os.Environ()); err == nil {
							executor.Input, executor.Env = nextInput, nextEnv
						} else {
							logger.Printf("刷新执行方启动输入失败：%v", err)
						}
					}
				}
				return
			}
			logger.Print("Bruma.app 换了新版本，退出由 launchd 用新的重起")
			stopChildren()
			os.Exit(75)
		}
		children = append(children, executor)
	} else if problem != nil {
		logger.Printf("设置读不到，不起通道和执行方：%v", problem)
	}

	var mainWindow, panel *application.WebviewWindow
	assets, err := fs.Sub(frontend, "frontend")
	if err != nil {
		logger.Fatal(err)
	}
	dashboard := &bruma.DashboardService{
		SettingsPath: path, Settings: settings, Children: children, Problem: problem,
		Models: models,
		Restart: func() error {
			go func() {
				time.Sleep(150 * time.Millisecond) // 让 Wails 先返回本次调用。
				logger.Print("设置页请求立即重启，停止子进程后由 launchd 重新启动 Bruma.app")
				stopChildren()
				os.Exit(75)
			}()
			return nil
		},
		Visible: func(compact bool) bool {
			if compact {
				return panel.IsVisible()
			}
			return mainWindow.IsVisible()
		},
		ShowMain: func() {
			panel.Hide()
			mainWindow.UnMinimise()
			mainWindow.Show().Focus()
		},
	}
	app := application.New(application.Options{
		Name: "Bruma",
		Mac: application.MacOptions{
			ActivationPolicy: application.ActivationPolicyAccessory,
			ApplicationShouldTerminateAfterLastWindowClosed: false,
		},
		Assets:   application.AssetOptions{Handler: application.BundledAssetFileServer(assets)},
		Services: []application.Service{application.NewService(dashboard)},
		OnShutdown: func() {
			// 先停执行方：它收到 SIGTERM 会等手上排着的事最多 5 秒。
			stopChildren()
			logger.Print("Bruma.app 退出")
		},
	})
	dashboard.OpenURL = app.Browser.OpenURL
	dashboard.ChooseDirectory = func() (string, error) {
		return app.Dialog.OpenFileWithOptions(&application.OpenFileDialogOptions{
			CanChooseDirectories: true,
			CanChooseFiles:       false,
			ShowHiddenFiles:      true,
			Directory:            bruma.PickerDirectory(path, home),
			Title:                "选择 Git 项目目录",
			Message:              "选择一个 Git 仓库目录",
			ButtonText:           "选择",
			Window:               mainWindow,
		}).PromptForSingleSelection()
	}
	mainWindow = app.Window.NewWithOptions(application.WebviewWindowOptions{
		Name: "bruma-main", Title: "Bruma", Width: 1120, Height: 760,
		MinWidth: 760, MinHeight: 540, URL: "/index.html", Hidden: true,
	})
	panel = app.Window.NewWithOptions(application.WebviewWindowOptions{
		Name: "bruma-menu-panel", Title: "Bruma", Width: 370, Height: 474,
		MinWidth: 370, MinHeight: 430, MaxWidth: 370, MaxHeight: 640,
		URL: "/index.html?view=panel", Hidden: true, DisableResize: true, AlwaysOnTop: true, HideOnFocusLost: true, HideOnEscape: true,
		Frameless: true, BackgroundType: application.BackgroundTypeTranslucent,
		Mac: application.MacWindow{
			WindowClass:        application.MacWindowClassPanel,
			PanelPreferences:   application.MacPanelPreferences{NonActivating: true},
			Backdrop:           application.MacBackdropTranslucent,
			CornerRadius:       12,
			TitleBar:           application.MacTitleBarHidden,
			CollectionBehavior: application.MacWindowCollectionBehaviorCanJoinAllSpaces | application.MacWindowCollectionBehaviorFullScreenAuxiliary,
		},
	})
	for _, window := range []*application.WebviewWindow{mainWindow, panel} {
		window.RegisterHook(events.Common.WindowClosing, func(event *application.WindowEvent) {
			event.Cancel()
			window.Hide()
		})
	}

	tray := app.SystemTray.New()
	menu := app.NewMenu()
	headline := menu.Add("正在启动…").SetEnabled(false)
	detail := menu.Add("").SetEnabled(false)
	menu.AddSeparator()
	menu.Add("打开 Bruma").OnClick(func(*application.Context) { dashboard.OpenMain() })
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
	tray.AttachWindow(panel).WindowOffset(4)
	tray.SetTemplateIcon(bruma.TrayIcon)
	tray.OnRightClick(func() {
		panel.Hide()
		tray.OpenMenu()
	})
	tray.SetMenu(menu)

	last := ""
	show := func(status bruma.Status, line string) {
		application.InvokeSync(func() {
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
			go watch(path, settings, children, show)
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

func watch(path string, settings bruma.Settings, children []*bruma.Child, show func(bruma.Status, string)) {
	for {
		status, line := bruma.Probe(path, settings, children)
		show(status, line)
		time.Sleep(10 * time.Second)
	}
}

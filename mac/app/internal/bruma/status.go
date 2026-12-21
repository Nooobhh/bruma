package bruma

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

// Level 决定面板和主窗口的状态灯颜色。
type Level int

const (
	Down    Level = iota // 红：连不上中台（通道断了，或中台没回话）
	Waiting              // 黄：中台连得上，这台的执行方没连上（正在起、刚崩了在重起、正在换新代码）
	Up                   // 绿：执行方在线
)

// Health 是中台 /health 的回答。
type Health struct {
	Version   string `json:"version"`
	Executors []struct {
		Worker  string `json:"worker"`
		Host    string `json:"host"`
		Version string `json:"version"`
	} `json:"executors"`
}

// Status 是菜单里显示的状态。
type Status struct {
	generation string // 仅用于联系本次探测确认的独立 Worker
	Level      Level  `json:"level"`
	Text       string `json:"text"`               // 面板和右键菜单第一行显示的状态
	Hub        string `json:"hub,omitempty"`      // 中台的版本
	Executor   string `json:"executor,omitempty"` // 这台执行方的版本
}

// Fetch 问一次中台的 /health，限 3 秒。
func Fetch(ctx context.Context, hub string) (*Health, error) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, hub+"/health", nil)
	if err != nil {
		return nil, err
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("/health 回了 %d", response.StatusCode)
	}
	var health Health
	if err := json.NewDecoder(response.Body).Decode(&health); err != nil {
		return nil, fmt.Errorf("/health 的回答读不懂：%w", err)
	}
	return &health, nil
}

// Judge 按 /health 的回答定状态：只认名字和机器都对得上的那个执行方，别的机器的不算。
func Judge(health *Health, err error, worker, host string) Status {
	if err != nil {
		return Status{Level: Down, Text: "连不上中台"}
	}
	for _, executor := range health.Executors {
		if executor.Worker == worker && executor.Host == host {
			return Status{Level: Up, Text: "执行方在线", Hub: health.Version, Executor: executor.Version}
		}
	}
	return Status{Level: Waiting, Text: "执行方没连上中台", Hub: health.Version}
}

// Probe 独立模式只认自己守护的那个进程，不问中台。扫描暂停时亮黄灯。
func Probe(path string, settings Settings, children []*Child) (Status, string) {
	short := func(version string) string {
		if len(version) > 7 {
			return version[:7]
		}
		return version
	}
	if settings.Mode == "standalone" {
		var h struct {
			PID, Parent                                       int
			Instance, Generation, Repo, Worker, Host, Version string
			Heartbeat                                         int64
			Scan                                              struct {
				Status, Error string
				Registered    int
			}
			CICD struct {
				Reason   string
				Runnable bool
			}
		}
		raw, err := os.ReadFile(filepath.Join(filepath.Dir(path), "worker-health.json"))
		if err != nil || json.Unmarshal(raw, &h) != nil || h.Scan.Status == "" || h.CICD.Reason == "" || h.PID <= 0 || len(children) != 1 || children[0].PID() != h.PID || h.Parent != os.Getpid() ||
			h.Instance == "" || h.Generation == "" || h.Worker != settings.Worker || h.Host != settings.Host || h.Repo != settings.Repo {
			return Status{Level: Down, Text: "本机执行方失联"}, "没有当前进程的心跳"
		}
		if age := time.Since(time.UnixMilli(h.Heartbeat)); age < 0 || age > 15*time.Second {
			return Status{Level: Down, Text: "本机执行方失联"}, "心跳过期"
		}
		line := fmt.Sprintf("PID %d", h.PID)
		if h.Version != "" {
			line += " · 版本 " + short(h.Version)
		}
		summary := "正在发现项目"
		if h.Scan.Status == "ready" {
			summary = fmt.Sprintf("已登记 %d 个项目", h.Scan.Registered)
		} else if h.Scan.Status == "error" {
			summary = "项目发现异常"
			line += " · " + h.Scan.Error
		}
		level := Waiting
		if h.CICD.Runnable && h.Scan.Status == "ready" {
			level = Up
		}
		return Status{Level: level, Text: "本机执行方在线，" + summary, Executor: h.Version, generation: h.Generation}, line + " · " + h.CICD.Reason
	}
	health, err := Fetch(context.Background(), settings.Hub)
	status := Judge(health, err, settings.Worker, settings.Host)
	line := ""
	switch status.Level {
	case Up:
		line = fmt.Sprintf("%s@%s · 版本 %s", settings.Worker, settings.Host, short(status.Executor))
	case Waiting:
		line = fmt.Sprintf("中台 %s 在线，%s@%s 还没连上", short(status.Hub), settings.Worker, settings.Host)
	case Down:
		for _, child := range children {
			if child.Name == "通道" && !child.Running() {
				line = "通道断了，正在重连"
			}
		}
		if line == "" {
			line = fmt.Sprintf("%s 没回话", settings.Hub)
		}
	}
	return status, line
}

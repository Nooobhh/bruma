package bruma

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// Level 决定面板和主窗口的状态灯颜色。
type Level int

const (
	Down    Level = iota // 没有当前 Worker 的有效心跳
	Waiting              // 正在扫描或暂停调度
	Up                   // 绿：执行方在线
)

// Status 是菜单里显示的状态。
type Status struct {
	generation string // 仅用于联系本次探测确认的独立 Worker
	Level      Level  `json:"level"`
	Text       string `json:"text"`               // 面板和右键菜单第一行显示的状态
	Executor   string `json:"executor,omitempty"` // 这台执行方的版本
}

// Probe 只认应用正在守护的进程。
func Probe(path string, settings Settings, executor *Child) (Status, string) {
	short := func(version string) string {
		if len(version) > 7 {
			return version[:7]
		}
		return version
	}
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
	if err != nil || json.Unmarshal(raw, &h) != nil || h.Scan.Status == "" || h.CICD.Reason == "" || h.PID <= 0 || executor == nil || executor.PID() != h.PID || h.Parent != os.Getpid() ||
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

// Package bruma 是 Bruma.app（Mac 菜单栏应用）里不碰界面的部分：读设置、守子进程、看中台的状态。
package bruma

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// Settings 是 ~/.local/share/bruma/executor.json：执行方进程（bin/executor.mjs）读同一份，Bruma.app 只用其中几项。
type Settings struct {
	Mode          string            `json:"mode"`
	Repo          string            `json:"repo"`   // 发布目录，执行方从这里加载
	Hub           string            `json:"hub"`    // 执行方连的中台地址，经通道时是本机端口
	Worker        string            `json:"worker"` // 执行方在中台上的名字
	Host          string            `json:"host"`
	Log           string            `json:"log"`  // 执行方自己的日志
	Node          string            `json:"node"` // 跑执行方的 node
	Tunnel        *Tunnel           `json:"tunnel,omitempty"`
	source        json.RawMessage   // 应用启动时的完整配置，子进程自动重起时仍用同一份
	EvaluationBox string            `json:"evaluationBox,omitempty"`
	ConfirmPaths  []string          `json:"confirmPaths,omitempty"`
	Evaluate      []EvaluationModel `json:"evaluate,omitempty"`
}

type EvaluationModel struct {
	Env       string `json:"env"`
	Model     string `json:"model"`
	Reasoning bool   `json:"reasoning,omitempty"`
}

// Tunnel：中台在别的机器上时，起 SSH 端口转发，执行方照旧连本机端口。
type Tunnel struct {
	Host   string `json:"host"`
	Local  int    `json:"local"`
	Remote int    `json:"remote"`
}

// Load 读设置；缺了要用的项就报错。
func Load(path string) (Settings, error) {
	var s Settings
	raw, err := os.ReadFile(path)
	if err != nil {
		return s, err
	}
	if err := json.Unmarshal(raw, &s); err != nil {
		return s, fmt.Errorf("%s 不是合法的 JSON：%w", path, err)
	}
	for name, value := range map[string]string{"repo": s.Repo, "worker": s.Worker, "host": s.Host, "log": s.Log, "node": s.Node} {
		if value == "" {
			return s, fmt.Errorf("%s 缺少 %s", path, name)
		}
	}
	switch s.Mode {
	case "standalone":
		s.Hub, s.Tunnel = "", nil
	case "", "hub": // 没写 mode 的旧安装
		s.Mode = "hub"
		if strings.TrimSpace(s.Hub) == "" {
			return s, fmt.Errorf("%s 缺少 hub", path)
		}
	default:
		return s, fmt.Errorf("%s 的 mode 不支持：%s", path, s.Mode)
	}
	if s.Tunnel != nil && (s.Tunnel.Host == "" || s.Tunnel.Local <= 0 || s.Tunnel.Remote <= 0) {
		return s, fmt.Errorf("%s 的 tunnel 要写 host、local、remote", path)
	}
	s.source = raw
	return s, nil
}

// RecordMode 只在应用启动时记录实际采用的模式；重载不重读设置，安装时按 launchd 的 PID 核对。
func (s Settings) RecordMode(share string) error {
	path := filepath.Join(share, "app-mode.json")
	data, err := json.Marshal(map[string]any{"pid": os.Getpid(), "mode": s.Mode})
	if err != nil {
		return err
	}
	if err := os.WriteFile(path+".new", data, 0o600); err != nil {
		return err
	}
	return os.Rename(path+".new", path)
}

// Args 是 ssh 的参数：把本机端口转到中台那台机器的本机端口（中台只听本机、不对外开口），
// 靠本机配好的 SSH 密钥和主机别名（如 ~/.ssh/config 里的 hub-host）；连不上、转发不成就退出，由 Bruma.app 重起。
func (t Tunnel) Args() []string {
	return []string{"-N", "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
		"-L", fmt.Sprintf("127.0.0.1:%d:127.0.0.1:%d", t.Local, t.Remote), t.Host}
}

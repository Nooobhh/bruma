// Package bruma 是 Bruma.app（Mac 菜单栏应用）里不碰界面的部分：读设置、守子进程、看中台的状态、画菜单栏图标。
package bruma

import (
	"encoding/json"
	"fmt"
	"os"
)

// Settings 是 ~/.local/share/bruma/executor.json：执行方进程（bin/executor.mjs）读同一份，Bruma.app 只用其中几项。
type Settings struct {
	Repo          string   `json:"repo"`   // 发布目录，执行方从这里加载
	Hub           string   `json:"hub"`    // 执行方连的中台地址，经通道时是本机端口
	Worker        string   `json:"worker"` // 执行方在中台上的名字
	Host          string   `json:"host"`
	Log           string   `json:"log"`  // 执行方自己的日志
	Node          string   `json:"node"` // 跑执行方的 node
	Tunnel        *Tunnel  `json:"tunnel,omitempty"`
	EvaluationBox string   `json:"evaluationBox,omitempty"`
	ConfirmPaths  []string `json:"confirmPaths,omitempty"`
	Evaluate      []struct {
		Env       string `json:"env"`
		Model     string `json:"model"`
		Reasoning bool   `json:"reasoning,omitempty"`
	} `json:"evaluate,omitempty"`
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
	for name, value := range map[string]string{"repo": s.Repo, "hub": s.Hub, "worker": s.Worker, "host": s.Host, "log": s.Log, "node": s.Node} {
		if value == "" {
			return s, fmt.Errorf("%s 缺少 %s", path, name)
		}
	}
	if s.Tunnel != nil && (s.Tunnel.Host == "" || s.Tunnel.Local <= 0 || s.Tunnel.Remote <= 0) {
		return s, fmt.Errorf("%s 的 tunnel 要写 host、local、remote", path)
	}
	return s, nil
}

// Args 是 ssh 的参数：把本机端口转到中台那台机器的本机端口（中台只听本机、不对外开口），
// 靠本机配好的 SSH 密钥和主机别名（如 ~/.ssh/config 里的 hub-host）；连不上、转发不成就退出，由 Bruma.app 重起。
func (t Tunnel) Args() []string {
	return []string{"-N", "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
		"-L", fmt.Sprintf("127.0.0.1:%d:127.0.0.1:%d", t.Local, t.Remote), t.Host}
}

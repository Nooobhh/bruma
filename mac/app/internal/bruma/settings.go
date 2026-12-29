// Package bruma 是 Bruma.app（Mac 菜单栏应用）里不碰界面的部分：读设置、守子进程、看本机 Worker 的心跳。
package bruma

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
)

// Settings 是 ~/.local/share/bruma/executor.json：执行方进程（bin/executor.mjs）读同一份，Bruma.app 只用其中几项。
type Settings struct {
	Mode     string            `json:"mode"`
	Repo     string            `json:"repo"`   // 发布目录，执行方从这里加载
	Worker   string            `json:"worker"` // Worker 名称
	Host     string            `json:"host"`
	Log      string            `json:"log"`  // 执行方自己的日志
	Node     string            `json:"node"` // 跑执行方的 node
	source   json.RawMessage   // 本次加载的完整配置
	Evaluate []EvaluationModel `json:"evaluate,omitempty"`
}

type EvaluationModel struct {
	Env       string `json:"env"`
	Model     string `json:"model"`
	Reasoning bool   `json:"reasoning,omitempty"`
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
	if s.Mode != "standalone" {
		return s, fmt.Errorf("%s 只支持独立 Worker，请用 bruma app install --mode standalone 配置", path)
	}
	s.source = raw
	return s, nil
}

// 安装器在热换前核对启动时的模式和 launchd PID。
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

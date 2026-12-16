package bruma

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"time"
)

// Level 是菜单栏圆点的颜色。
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
	Level    Level
	Text     string // 一句话：菜单第一行和图标的提示
	Hub      string // 中台的版本
	Executor string // 这台执行方的版本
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

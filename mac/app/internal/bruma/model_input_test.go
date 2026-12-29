package bruma

import (
	"encoding/json"
	"strings"
	"testing"
)

type memorySecretStore struct {
	values map[string]string
	err    error
}

func (m *memorySecretStore) Get(account string) (string, error) {
	if m.err != nil {
		return "", m.err
	}
	return m.values[account], nil
}

func (m *memorySecretStore) Set(account, value string) error {
	if m.values == nil {
		m.values = map[string]string{}
	}
	m.values[account] = value
	return m.err
}

func TestStandaloneRuntimeOnlyPassesFirstModelKey(t *testing.T) {
	settings := Settings{Mode: "standalone", Evaluate: []EvaluationModel{{Env: "MODEL_KEY"}, {Env: "OTHER_KEY"}}}
	store := &memorySecretStore{values: map[string]string{"MODEL_KEY": "active", "OTHER_KEY": "unused"}}
	input, env, err := (ModelConfig{Store: store}).RuntimeInput(settings, []string{"OTHER_KEY=unused", "MODEL_KEY=active"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(input), `"MODEL_KEY":"active"`) || strings.Contains(string(input), "OTHER_KEY") || strings.Contains(string(input), "CRITIC_") {
		t.Error("独立 Worker 只应收到首个评估模型的密钥与网关地址")
	}
	if strings.Contains(strings.Join(env, "\n"), "_KEY=") {
		t.Error("新旧模型密钥均不得进入子进程环境")
	}
}

func TestRuntimeInputKeepsModelSecretsOutOfWorkerEnvironment(t *testing.T) {
	settings := Settings{Mode: "standalone", source: []byte(`{"mode":"standalone","modelBaseURL":"https://model.example"}`), Evaluate: []EvaluationModel{{Env: "MODEL_KEY"}}}
	input, env, err := (ModelConfig{Lookup: func(name string) string { return name + "-value" }}).RuntimeInput(settings, []string{"PATH=/bin", "MODEL_KEY=inherited-secret", "JEV_API_KEY=inherited-secret", "BRUMA_APP_MODE=old"})
	if err != nil {
		t.Fatal(err)
	}
	var launch struct {
		Settings map[string]any    `json:"settings"`
		Keys     map[string]string `json:"keys"`
	}
	if err := json.Unmarshal(input, &launch); err != nil {
		t.Fatal(err)
	}
	if launch.Settings["modelBaseURL"] != "https://model.example" || len(launch.Keys) != 2 || launch.Keys["JEV_BASE_URL"] != "JEV_BASE_URL-value" || launch.Keys["MODEL_KEY"] != "MODEL_KEY-value" {
		t.Fatalf("启动输入：%s", input)
	}
	if strings.Contains(strings.Join(env, "\n"), "MODEL_KEY") || strings.Contains(strings.Join(env, "\n"), "JEV_API_KEY") || strings.Contains(strings.Join(env, "\n"), "inherited-secret") {
		t.Fatalf("模型密钥进入 Worker 环境：%v", env)
	}
	if strings.Join(env, "\n") != "PATH=/bin\nBRUMA_APP_MODE=standalone\nBRUMA_APP_INPUT=1" {
		t.Fatalf("Worker 环境丢失普通环境或重复模式值：%v", env)
	}
}

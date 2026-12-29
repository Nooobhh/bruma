package bruma

import (
	"encoding/json"
	"os"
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

func TestStandaloneModelConfigDoesNotReadLegacyHubEnvironment(t *testing.T) {
	legacy := t.TempDir() + "/jev.env"
	if err := os.WriteFile(legacy, []byte("JEV_BASE_URL=https://legacy.example\nMODEL_KEY=legacy-value\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	store := &memorySecretStore{values: map[string]string{"MODEL_KEY": "keychain-value"}}
	config := ModelConfig{Store: store, EnvFile: legacy}
	values, err := config.values("standalone", []EvaluationModel{{Env: "MODEL_KEY"}})
	if err != nil || values["MODEL_KEY"] != "keychain-value" || values["JEV_BASE_URL"] != "" {
		t.Fatalf("独立模式只读本机密钥存储评估密钥，不读中台环境文件：%v %v", values, err)
	}
}

func TestHubModelConfigReadsLegacyEnvironmentAndSecretStore(t *testing.T) {
	legacy := t.TempDir() + "/jev.env"
	if err := os.WriteFile(legacy, []byte("JEV_BASE_URL=https://legacy.example\nJEV_API_KEY=legacy-jev\nCRITIC_MODEL=critic\nMODEL_KEY=legacy-model\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	store := &memorySecretStore{values: map[string]string{"JEV_API_KEY": "keychain-jev", "MODEL_KEY": "keychain-model"}}
	values, err := (ModelConfig{Store: store, EnvFile: legacy}).values("hub", []EvaluationModel{{Env: "MODEL_KEY"}})
	if err != nil || values["JEV_BASE_URL"] != "https://legacy.example" || values["JEV_API_KEY"] != "keychain-jev" || values["MODEL_KEY"] != "keychain-model" || values["CRITIC_MODEL"] != "critic" {
		t.Fatalf("hub 模式兼容原配置来源：%v %v", values, err)
	}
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
	store := &memorySecretStore{values: map[string]string{"JEV_API_KEY": "jev-key", "MODEL_KEY": "model-key"}}
	settings := Settings{Mode: "hub", source: []byte(`{"mode":"hub","modelBaseURL":"https://model.example","evaluate":[{"env":"MODEL_KEY","model":"reviewer"}]}`), Evaluate: []EvaluationModel{{Env: "MODEL_KEY", Model: "reviewer"}}}
	input, env, err := (ModelConfig{Store: store}).RuntimeInput(settings, []string{"PATH=/bin", "MODEL_KEY=inherited-secret", "JEV_API_KEY=inherited-secret", "BRUMA_APP_MODE=old"})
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
	if launch.Settings["modelBaseURL"] != "https://model.example" || launch.Keys["JEV_API_KEY"] != "jev-key" || launch.Keys["MODEL_KEY"] != "model-key" {
		t.Fatalf("启动输入：%s", input)
	}
	if strings.Contains(strings.Join(env, "\n"), "MODEL_KEY") || strings.Contains(strings.Join(env, "\n"), "JEV_API_KEY") || strings.Contains(strings.Join(env, "\n"), "inherited-secret") {
		t.Fatalf("模型密钥进入 Worker 环境：%v", env)
	}
	if strings.Join(env, "\n") != "PATH=/bin\nBRUMA_APP_MODE=hub\nBRUMA_APP_INPUT=1" {
		t.Fatalf("Worker 环境丢失普通环境或重复模式值：%v", env)
	}
	if !strings.Contains(string(input), "jev-key") || strings.Contains(string(input), "other-secret") {
		t.Fatalf("启动标准输入未包含模型密钥：%s", input)
	}
}

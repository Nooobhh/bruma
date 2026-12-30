package bruma

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

type PendingSummary struct {
	Integration     string   `json:"integration"`
	CheckStages     []string `json:"checkStages"`
	CheckCommands   []string `json:"checkCommands"`
	EvaluateStage   string   `json:"evaluateStage"`
	EvaluateCommand string   `json:"evaluateCommand"`
	EvaluateDir     string   `json:"evaluateDir"`
	EvaluateJunit   string   `json:"evaluateJunit"`
	CriticalPaths   []string `json:"criticalPaths"`
	ConfirmPaths    []string `json:"confirmPaths"`
	Merge           string   `json:"merge"`
	Publish         string   `json:"publish"`
}

type DashboardProject struct {
	ConfigState         string          `json:"configState"`
	IntendedIntegration string          `json:"intendedIntegration"`
	PendingSummary      *PendingSummary `json:"pendingSummary"`
	Revision            string          `json:"revision"`
	ConfiguredEvaluate  bool            `json:"configuredEvaluate"`
	Name                string          `json:"name"`
	Repo                string          `json:"repo"`
	Description         string          `json:"description"`
	Registered          bool            `json:"registered"`
	DefaultBranch       string          `json:"defaultBranch"`
	CI                  bool            `json:"ci"`
	CD                  bool            `json:"cd"`
	DeliveryEligible    bool            `json:"deliveryEligible"`
	DeliveryError       string          `json:"deliveryError"`
	CheckStages         []string        `json:"checkStages"`
	Error               string          `json:"error"`
	Path                string          `json:"path"`
	Disabled            bool            `json:"disabled"`
	ConfiguredCI        bool            `json:"configuredCI"`
	ConfiguredCD        bool            `json:"configuredCD"`
	Integration         string          `json:"integration"`
}

type DashboardDecision struct {
	ID       string `json:"id"`
	Kind     string `json:"kind"`
	Reason   string `json:"reason"`
	Ref      string `json:"ref,omitempty"`
	TestID   string `json:"testId,omitempty"`
	Evidence string `json:"evidence,omitempty"`
	Choice   string `json:"choice,omitempty"`
	Expires  int64  `json:"expires"`
}

type DashboardTask struct {
	Key       string             `json:"key"`
	Repo      string             `json:"repo"`
	Kind      string             `json:"kind"`
	Number    int                `json:"number"`
	Merge     string             `json:"merge"`
	State     string             `json:"state"`
	Reason    string             `json:"reason"`
	Retryable bool               `json:"retryable,omitempty"`
	Backfill  string             `json:"backfill,omitempty"`
	URL       string             `json:"url"`
	Decision  *DashboardDecision `json:"decision,omitempty"`
}

type DashboardProblem struct {
	Name  string `json:"name"`
	Repo  string `json:"repo"`
	Error string `json:"error"`
}

type DashboardSnapshot struct {
	Worker  string `json:"worker"`
	Status  Status `json:"status"`
	Detail  string `json:"detail"`
	Problem string `json:"problem"`
	CICD    *struct {
		Enabled bool   `json:"enabled"`
		Error   string `json:"error"`
	} `json:"cicd"`
	Projects []DashboardProject `json:"projects"`
	Tasks    []DashboardTask    `json:"tasks"`
	Problems []DashboardProblem `json:"problems"`
}

type DashboardService struct {
	SettingsPath    string
	Settings        Settings
	Executor        *Child
	Visible         func(bool) bool
	Problem         error
	ShowMain        func()
	OpenURL         func(string) error
	ChooseDirectory func() (string, error)
	Models          ModelConfig
	Restart         func() error
	restarting      atomic.Bool
}

func (s *DashboardService) RestartApp() error {
	if s.Restart == nil {
		return fmt.Errorf("当前无法重启 Bruma.app")
	}
	if !s.restarting.CompareAndSwap(false, true) {
		return fmt.Errorf("Bruma.app 正在重启")
	}
	if err := s.Restart(); err != nil {
		s.restarting.Store(false)
		return err
	}
	return nil
}

func (s *DashboardService) OpenMain() { s.ShowMain() }

func (s *DashboardService) OpenExecutorLog() error {
	if s.Problem != nil {
		return s.Problem
	}
	return exec.Command("/usr/bin/open", "-a", "Console", s.Settings.Log).Run()
}

var pullRequest = regexp.MustCompile(`^https://github[.]com/[A-Za-z0-9-]+/[A-Za-z0-9_.-]+/pull/[1-9][0-9]*$`)

func (s *DashboardService) OpenPullRequest(address string) error {
	if !pullRequest.MatchString(address) {
		return fmt.Errorf("链接不是 GitHub 拉取请求")
	}
	return s.OpenURL(address)
}

func (s *DashboardService) SetCICD(enabled bool) error {
	if s.Problem != nil {
		return s.Problem
	}
	status, _ := Probe(s.SettingsPath, s.Settings, s.Executor)
	return callWorker(status.generation, map[string]any{"action": "set-cicd", "enabled": enabled}, nil)
}

func (s *DashboardService) SelectProjectDirectory() (string, error) {
	if s.Problem != nil {
		return "", s.Problem
	}
	status, _ := Probe(s.SettingsPath, s.Settings, s.Executor)
	if status.Level == Down {
		return "", fmt.Errorf("本机 Worker 不在线")
	}
	if s.ChooseDirectory == nil {
		return "", fmt.Errorf("无法打开目录选择器")
	}
	return s.ChooseDirectory()
}

func (s *DashboardService) InspectProject(path string) (DashboardProject, error) {
	return s.projectRequest(path, map[string]any{"action": "inspect-project"})
}

func (s *DashboardService) RegisterProject(path, description, integration, check, publish string, draft, confirmExternalOwner bool) (DashboardProject, error) {
	return s.projectRequest(path, map[string]any{"action": "register-project", "draft": draft, "confirmExternalOwner": confirmExternalOwner,
		"description": description, "integration": integration, "check": check, "publish": publish})
}

func (s *DashboardService) ConfirmProject(path, revision, repo string, confirmExternalOwner bool) (DashboardProject, error) {
	return s.projectRequest(path, map[string]any{"action": "confirm-project", "revision": revision, "repo": repo, "confirmExternalOwner": confirmExternalOwner})
}

func (s *DashboardService) projectRequest(path string, request map[string]any) (DashboardProject, error) {
	var result struct {
		Project DashboardProject `json:"project"`
	}
	if s.Problem != nil {
		return result.Project, s.Problem
	}
	if !filepath.IsAbs(path) {
		return result.Project, fmt.Errorf("项目路径必须是绝对路径")
	}
	status, _ := Probe(s.SettingsPath, s.Settings, s.Executor)
	if status.Level == Down {
		return result.Project, fmt.Errorf("本机 Worker 不在线")
	}
	request["path"] = filepath.Clean(path)
	err := callWorkerTimeout(status.generation, request, &result, 75*time.Second)
	return result.Project, err
}

func (s *DashboardService) RetryTask(repo, key string) (DashboardTask, error) {
	return s.enqueueTask(repo, key, map[string]any{"action": "retry"})
}

func (s *DashboardService) ConfirmBackfill(repo, key, binding string) (DashboardTask, error) {
	if strings.TrimSpace(binding) == "" {
		return DashboardTask{}, fmt.Errorf("缺少补发目标")
	}
	return s.enqueueTask(repo, key, map[string]any{"action": "backfill", "binding": binding})
}

func (s *DashboardService) enqueueTask(repo, key string, request map[string]any) (DashboardTask, error) {
	var result struct {
		Task DashboardTask `json:"task"`
	}
	if s.Problem != nil {
		return result.Task, s.Problem
	}
	if strings.TrimSpace(repo) == "" || strings.TrimSpace(key) == "" {
		return result.Task, fmt.Errorf("缺少任务目标")
	}
	status, _ := Probe(s.SettingsPath, s.Settings, s.Executor)
	if status.Level == Down {
		return result.Task, fmt.Errorf("本机 Worker 不在线")
	}
	request["repo"], request["key"], request["wait"] = strings.ToLower(repo), key, false
	err := callWorkerTimeout(status.generation, request, &result, 75*time.Second)
	return result.Task, err
}

func (s *DashboardService) Decide(repo, key, id, choice string) (DashboardTask, error) {
	var result struct {
		Task DashboardTask `json:"task"`
	}
	if s.Problem != nil {
		return result.Task, s.Problem
	}
	if choice != "approve" && choice != "reject" {
		return result.Task, fmt.Errorf("裁决结果只能是 approve 或 reject")
	}
	if strings.TrimSpace(id) == "" {
		return result.Task, fmt.Errorf("缺少裁决编号")
	}
	status, _ := Probe(s.SettingsPath, s.Settings, s.Executor)
	if status.Level == Down {
		return result.Task, fmt.Errorf("本机 Worker 不在线")
	}
	err := callWorkerTimeout(status.generation, map[string]any{"action": "decide", "repo": repo, "key": key, "id": id, "choice": choice}, &result, 75*time.Second)
	return result.Task, err
}

// 隐藏的 WebView 也会在启动时加载，首次查询和窗口显示事件可能先后到达。
func (s *DashboardService) Snapshot(compact bool) *DashboardSnapshot {
	if !s.Visible(compact) {
		return nil
	}
	d := &DashboardSnapshot{Worker: s.Settings.Worker}
	if s.Problem != nil {
		d.Status, d.Detail = Status{Level: Down, Text: "设置读不到"}, s.Problem.Error()
		return d
	}
	d.Status, d.Detail = Probe(s.SettingsPath, s.Settings, s.Executor)
	if d.Status.Level != Down {
		if err := callWorker(d.Status.generation, map[string]string{"action": "dashboard"}, d); err != nil {
			d.Problem = "读取 Worker 数据失败：" + err.Error()
			d.CICD = nil
		}
	}
	return d
}

// 和 mac/cli/worker-ipc.mjs 共用一问一答的协议。只联系 Probe 核对过的子进程。
var generationID = regexp.MustCompile("^[a-f0-9-]{36}$")

func callWorker(generation string, request any, result any) error {
	return callWorkerTimeout(generation, request, result, 4*time.Second)
}

func callWorkerTimeout(generation string, request any, result any, timeout time.Duration) error {
	if !generationID.MatchString(generation) {
		return fmt.Errorf("本机 Worker 不在线")
	}
	directory := filepath.Join("/tmp", "bruma-"+generation)
	info, err := os.Lstat(directory)
	if err != nil {
		return err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !info.IsDir() || !ok || int(stat.Uid) != os.Getuid() {
		return fmt.Errorf("Worker IPC 目录不属于当前用户")
	}
	connection, err := net.DialTimeout("unix", filepath.Join(directory, "worker.sock"), 3*time.Second)
	if err != nil {
		return err
	}
	defer connection.Close()
	_ = connection.SetDeadline(time.Now().Add(timeout))
	if err := json.NewEncoder(connection).Encode(request); err != nil {
		return err
	}
	data, err := io.ReadAll(io.LimitReader(connection, 32<<20))
	if err != nil {
		return err
	}
	var envelope struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal(data, &envelope); err != nil {
		return err
	}
	if !envelope.OK {
		return fmt.Errorf("Worker：%s", envelope.Error)
	}
	if result != nil {
		return json.Unmarshal(data, result)
	}
	return nil
}

package bruma

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

type FileSecretStore struct {
	Path string
}

func (s FileSecretStore) read() (map[string]any, error) {
	values, err := readSettingsObject(s.Path)
	if os.IsNotExist(err) {
		return map[string]any{}, nil
	}
	if err != nil {
		// JSON 解析错误可能带有原文，不向日志或界面转发。
		return nil, fmt.Errorf("无法读取本机密钥文件 %s，请检查权限和 JSON 对象格式", s.Path)
	}
	for account, raw := range values {
		value, ok := raw.(string)
		if !ok {
			return nil, fmt.Errorf("本机密钥文件 %s 格式错误，密钥必须是字符串", s.Path)
		}
		if strings.TrimSpace(account) == "" || strings.TrimSpace(value) == "" {
			delete(values, account)
		}
	}
	return values, nil
}

func (s FileSecretStore) Get(account string) (string, error) {
	values, err := s.read()
	value, _ := values[account].(string)
	return value, err
}

// 两个保存按钮可以同时调用，读、改、替换文件必须串行。
var secretWriteMu sync.Mutex

func (s FileSecretStore) Set(account, value string) error {
	if strings.TrimSpace(account) == "" || strings.TrimSpace(value) == "" {
		return fmt.Errorf("密钥名和密钥不能为空")
	}
	secretWriteMu.Lock()
	defer secretWriteMu.Unlock()
	if err := os.MkdirAll(filepath.Dir(s.Path), 0o700); err != nil {
		return err
	}
	values, err := s.read()
	if err != nil {
		return err
	}
	values[account] = value
	return writeSettingsObject(s.Path, values)
}

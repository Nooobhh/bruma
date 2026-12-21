package bruma

import _ "embed"

// TrayIcon 只保留定稿中的雁群轮廓，菜单栏按背景明暗着色。
//
//go:embed tray.png
var TrayIcon []byte

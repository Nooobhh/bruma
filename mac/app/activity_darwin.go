package main

/*
#cgo CFLAGS: -x objective-c
#cgo LDFLAGS: -framework Foundation
#import <Foundation/Foundation.h>

static void *beginWorkerActivity(void) {
	@autoreleasepool {
		id token = [[NSProcessInfo processInfo]
			beginActivityWithOptions:NSActivityUserInitiatedAllowingIdleSystemSleep
			reason:@"窗口隐藏时继续处理本机检查与交付"];
		return [token retain];
	}
}

static void endWorkerActivity(void *token) {
	@autoreleasepool {
		[[NSProcessInfo processInfo] endActivity:(id)token];
		[(id)token release];
	}
}
*/
import "C"

import "sync"

// 避免隐藏窗口后 App Nap 降低调度频率，但不阻止 Mac 空闲休眠。
func beginWorkerActivity() func() {
	token := C.beginWorkerActivity()
	return sync.OnceFunc(func() { C.endWorkerActivity(token) })
}

package bruma

/*
#cgo LDFLAGS: -framework CoreFoundation -framework Security
#include <Security/Security.h>
#include <stdlib.h>
#include <string.h>

// 直接由 Bruma.app 读写登录钥匙串，不经 shell 或外部解释器。
static OSStatus secret(const char *account, const void *value, long size, CFDataRef *result) {
	CFStringRef name = CFStringCreateWithCString(NULL, account, kCFStringEncodingUTF8);
	CFMutableDictionaryRef query = CFDictionaryCreateMutable(NULL, 0, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
	CFDictionarySetValue(query, kSecClass, kSecClassGenericPassword);
	CFDictionarySetValue(query, kSecAttrService, CFSTR("io.github.nooobhh.bruma"));
	CFDictionarySetValue(query, kSecAttrAccount, name);
	CFRelease(name);
	OSStatus status;
	if (result) {
		CFDictionarySetValue(query, kSecReturnData, kCFBooleanTrue);
		status = SecItemCopyMatching(query, (CFTypeRef *)result);
	} else {
		CFDataRef data = CFDataCreate(NULL, value, size);
		CFMutableDictionaryRef update = CFDictionaryCreateMutable(NULL, 0, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
		CFDictionarySetValue(update, kSecValueData, data);
		CFDictionarySetValue(query, kSecReturnData, kCFBooleanFalse);
		status = SecItemUpdate(query, update);
		if (status == errSecItemNotFound) {
			CFDictionarySetValue(query, kSecValueData, data);
			status = SecItemAdd(query, NULL);
		}
		CFRelease(update);
		CFRelease(data);
	}
	CFRelease(query);
	return status;
}
*/
import "C"

import (
	"fmt"
	"unsafe"
)

type macKeychain struct{}

func init() { LoginKeychain = macKeychain{} }

func (macKeychain) Get(account string) (string, error) {
	name := C.CString(account)
	defer C.free(unsafe.Pointer(name))
	var data C.CFDataRef
	status := C.secret(name, nil, 0, &data)
	if status == C.errSecItemNotFound {
		return "", nil
	}
	if status != C.errSecSuccess {
		return "", fmt.Errorf("无法读取 macOS 钥匙串（%d）", status)
	}
	defer C.CFRelease(C.CFTypeRef(data))
	length := C.int(C.CFDataGetLength(data))
	value := C.GoBytes(unsafe.Pointer(C.CFDataGetBytePtr(data)), length)
	return string(value), nil
}

func (macKeychain) Set(account, value string) error {
	name := C.CString(account)
	defer C.free(unsafe.Pointer(name))
	if status := C.secret(name, unsafe.Pointer(unsafe.StringData(value)), C.long(len(value)), nil); status != C.errSecSuccess {
		return fmt.Errorf("无法写入 macOS 钥匙串（%d）", status)
	}
	return nil
}

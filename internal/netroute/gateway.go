// Package netroute 只做一件事：查出本机默认路由的下一跳（网关/代理地址），
// 用于拓扑图里「本机 → 网关 → 境外服务器」这条链路的中间节点。
//
// 不引入额外依赖：三个平台各用一条系统命令读路由表，失败就返回空（拓扑图会自动省略中间层）。
package netroute

import (
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"time"
)

// Info 是默认路由的下一跳信息
type Info struct {
	Gateway string // 网关 IP，取不到为空
	Iface   string // 出口网卡名，取不到为空
}

var (
	mu       sync.Mutex
	cached   Info
	cachedAt time.Time
	ttl      = 60 * time.Second // 路由变化很少，缓存一分钟
)

// Default 返回默认网关（带 60 秒缓存）。
func Default() Info {
	mu.Lock()
	defer mu.Unlock()
	if !cachedAt.IsZero() && time.Since(cachedAt) < ttl {
		return cached
	}
	cached = lookup()
	cachedAt = time.Now()
	return cached
}

func lookup() Info {
	switch runtime.GOOS {
	case "darwin":
		return parseRouteGet(run("route", "-n", "get", "default"))
	case "linux":
		return parseIPRoute(run("ip", "route", "show", "default"))
	case "windows":
		return parseWindowsRoute(run("route", "print", "-4", "0.0.0.0"))
	}
	return Info{}
}

// run 执行命令并拿到 stdout，非零退出码也照样解析（route 在有些环境会带警告）
func run(name string, args ...string) string {
	out, err := exec.Command(name, args...).Output()
	if err != nil && len(out) == 0 {
		return ""
	}
	return string(out)
}

// macOS: route -n get default
//
//	  gateway: 192.168.0.1
//	interface: en0
func parseRouteGet(s string) Info {
	var info Info
	for _, line := range strings.Split(s, "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(line), ":")
		if !ok {
			continue
		}
		v = strings.TrimSpace(v)
		switch strings.TrimSpace(k) {
		case "gateway":
			info.Gateway = firstField(v)
		case "interface":
			info.Iface = firstField(v)
		}
	}
	return info
}

// Linux: ip route show default
//
//	default via 192.168.0.1 dev enp3s0 proto dhcp metric 100
func parseIPRoute(s string) Info {
	var info Info
	for _, line := range strings.Split(s, "\n") {
		f := strings.Fields(line)
		for i := 0; i < len(f); i++ {
			switch f[i] {
			case "via":
				if i+1 < len(f) && info.Gateway == "" {
					info.Gateway = f[i+1]
				}
			case "dev":
				if i+1 < len(f) && info.Iface == "" {
					info.Iface = f[i+1]
				}
			}
		}
		if info.Gateway != "" {
			break
		}
	}
	return info
}

// Windows: route print -4 0.0.0.0
//
//	0.0.0.0          0.0.0.0      192.168.0.1     192.168.0.100     25
func parseWindowsRoute(s string) Info {
	for _, line := range strings.Split(s, "\n") {
		f := strings.Fields(strings.TrimSpace(line))
		if len(f) < 3 {
			continue
		}
		if f[0] == "0.0.0.0" && f[1] == "0.0.0.0" && looksIPv4(f[2]) {
			return Info{Gateway: f[2]}
		}
	}
	return Info{}
}

func firstField(s string) string {
	if f := strings.Fields(s); len(f) > 0 {
		return f[0]
	}
	return ""
}

func looksIPv4(s string) bool {
	parts := strings.Split(s, ".")
	if len(parts) != 4 {
		return false
	}
	for _, p := range parts {
		if p == "" || len(p) > 3 {
			return false
		}
		for _, r := range p {
			if r < '0' || r > '9' {
				return false
			}
		}
	}
	return true
}

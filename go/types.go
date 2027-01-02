package crablet

import (
	"encoding/json"
	"fmt"
	"strconv"
	"time"
)

// Image is what a sandbox starts with.
type Image string

// The images. ImageCustom is what a sandbox from a Docker image's snapshot has,
// and can't be chosen.
const (
	ImageBase   Image = "base"
	ImageCI     Image = "ci"
	ImageCustom Image = "custom"
)

// Size is how much vCPU, memory and disk a sandbox has: one of the constants, or
// your own vCPU and GiB of memory, such as Size("2cpu-6g").
type Size string

// The sizes with a name: 2, 4 and 8 vCPU.
const (
	SizeSmall  Size = "small"
	SizeMedium Size = "medium"
	SizeLarge  Size = "large"
)

// User is who runs a sandbox's commands and owns its files.
type User string

// The users. UserUbuntu has sudo.
const (
	UserRoot   User = "root"
	UserUbuntu User = "ubuntu"
)

// Status is what a sandbox is doing. You can use it while it is running or
// paused. Using a paused one resumes it.
type Status string

// What a sandbox can be doing.
const (
	StatusCreating Status = "creating"
	StatusRunning  Status = "running"
	StatusPausing  Status = "pausing"
	StatusPaused   Status = "paused"
	StatusResuming Status = "resuming"
	StatusStopping Status = "stopping"
	StatusStopped  Status = "stopped"
)

// StopReason is why a sandbox stopped.
type StopReason string

// Why a sandbox can have stopped.
const (
	StopDeleted      StopReason = "deleted"
	StopExpired      StopReason = "expired"
	StopCreateFailed StopReason = "create_failed"
	StopLost         StopReason = "lost"
	StopNoCredit     StopReason = "no_credit"
)

// Kept is what a sandbox has from before it paused, or of the sandbox or snapshot
// it started from.
type Kept string

// With KeptMemory, its processes go on. With KeptFiles, only the files are there,
// so start its processes again.
const (
	KeptFiles  Kept = "files"
	KeptMemory Kept = "memory"
)

// SandboxInfo is a sandbox as the API describes it.
type SandboxInfo struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	// Labels are the ones you gave it.
	Labels      map[string]string `json:"labels"`
	WorkspaceID string            `json:"workspaceId"`
	Image       Image             `json:"image"`
	Size        Size              `json:"size"`
	User        User              `json:"user"`
	Status      Status            `json:"status"`
	// TimeoutSeconds is how long it may live. 0 if it has no deadline.
	TimeoutSeconds int `json:"timeoutSeconds"`
	// IdleTimeoutSeconds is how long nobody uses it before it pauses. 0 if it
	// never does or only has a deadline.
	IdleTimeoutSeconds int       `json:"idleTimeoutSeconds"`
	CreatedAt          time.Time `json:"createdAt"`
	// ExpiresAt is when it is deleted with its files. Zero while it runs without a
	// deadline.
	ExpiresAt time.Time `json:"expiresAt"`
	// PausedAt is zero unless it is paused.
	PausedAt time.Time `json:"pausedAt"`
	// StoppedAt is zero until it stopped.
	StoppedAt  time.Time  `json:"stoppedAt"`
	StopReason StopReason `json:"stopReason"`
	// ManagedBy is "ci" for a sandbox that runs a GitHub Actions job. You can
	// delete it but not use it.
	ManagedBy string `json:"managedBy"`
	// SnapshotID is the snapshot it started from.
	SnapshotID string `json:"snapshotId"`
	// Repo is nil if it was created without one, and for forks.
	Repo *SandboxRepo `json:"repo"`
	// Kept is empty if it started from an image and never paused.
	Kept Kept `json:"kept"`
	// Network is nil if it has full Internet access and no secrets.
	Network *NetworkRules `json:"network"`
}

// SandboxRepo is the repository that a sandbox was created with.
type SandboxRepo struct {
	URL string `json:"url"`
	// Path is the directory it is in.
	Path string `json:"path"`
	// SetupExecID is the command that gets it ready. Once that has exited with 0,
	// you can work in it.
	SetupExecID string `json:"setupExecId"`
}

type sandboxList struct {
	Sandboxes []*SandboxInfo `json:"sandboxes"`
	PageSize  int            `json:"pageSize"`
	Total     int            `json:"total"`
	Live      int            `json:"live"`
	LiveLimit int            `json:"liveLimit"`
}

// Network is which hosts a sandbox can reach, and which secrets it can use.
type Network struct {
	// AllowedHosts are the only hosts it can reach, besides the ones with a
	// secret. "*.example.com" covers every name under example.com. With nil, every
	// host is open. With an empty list, only the ones with a secret are.
	AllowedHosts []string `json:"allowedHosts,omitzero"`
	Secrets      []Secret `json:"secrets,omitempty"`
}

// String leaves out the values of the secrets.
func (n Network) String() string { return fmt.Sprintf("{%v %v}", n.AllowedHosts, n.Secrets) }

// GoString leaves out the values of the secrets.
func (n Network) GoString() string {
	return fmt.Sprintf("crablet.Network{AllowedHosts:%#v, Secrets:%#v}", n.AllowedHosts, n.Secrets)
}

// Secret sets a header on every HTTPS request to exactly this host, on its way
// out of the sandbox. Nothing in the sandbox can read the value.
type Secret struct {
	Host   string `json:"host"`
	Header string `json:"header"`
	Value  string `json:"value"`
	// Env is the environment variable that programs look for, such as GH_TOKEN.
	// In the sandbox it holds a placeholder, not the value.
	Env string `json:"env,omitempty"`
}

// String leaves out the value.
func (s Secret) String() string { return "{" + s.Host + " " + s.Header + " ...}" }

// GoString leaves out the value.
func (s Secret) GoString() string {
	return "crablet.Secret{Host:" + strconv.Quote(s.Host) + ", Header:" + strconv.Quote(s.Header) + ", Value:...}"
}

// NetworkRules are a sandbox's network rules, without the secrets' values.
type NetworkRules struct {
	// AllowedHosts are the hosts it can reach. Nil means every host.
	AllowedHosts []string     `json:"allowedHosts"`
	Secrets      []SecretRule `json:"secrets"`
}

// SecretRule is a [Secret] without its value.
type SecretRule struct {
	Host   string `json:"host"`
	Header string `json:"header"`
	// Env is the environment variable that holds a placeholder for it. Empty if
	// it has none.
	Env string `json:"env"`
}

// SnapshotStatus is whether sandboxes can start from a snapshot.
type SnapshotStatus string

// Sandboxes start only from a snapshot that is ready. One from a Docker image is
// building first.
const (
	SnapshotBuilding SnapshotStatus = "building"
	SnapshotReady    SnapshotStatus = "ready"
	SnapshotFailed   SnapshotStatus = "failed"
)

// SnapshotInfo is a snapshot: the files of a sandbox, without its processes.
type SnapshotInfo struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	// SandboxID is the sandbox it was taken of, or the one that made it from a
	// Docker image.
	SandboxID string `json:"sandboxId"`
	// Contents is always "files".
	Contents string         `json:"contents"`
	Status   SnapshotStatus `json:"status"`
	// Failure is why it failed, if it did.
	Failure string `json:"failure"`
	// FromImage is the Docker image it was made from, if it was.
	FromImage string `json:"fromImage"`
	Image     Image  `json:"image"`
	// Size is the smallest that a sandbox from it can have. Known once it is ready.
	Size Size `json:"size"`
	// User runs the commands in sandboxes from it.
	User User `json:"user"`
	// SizeBytes is how much it holds. 0 until it is ready.
	SizeBytes int64     `json:"sizeBytes"`
	CreatedAt time.Time `json:"createdAt"`
	// ExpiresAt is 30 days after you took it or last started a sandbox from it.
	ExpiresAt time.Time `json:"expiresAt"`
}

// SnapshotPage is one page of snapshots.
type SnapshotPage struct {
	Snapshots []*SnapshotInfo `json:"snapshots"`
	PageSize  int             `json:"pageSize"`
	// Total is how many there are on all pages.
	Total int `json:"total"`
}

// CommandResult is how a command ended, and all it printed.
type CommandResult struct {
	// ExitCode is -1 when it isn't known, which is only so next to an error.
	ExitCode int
	Stdout   string
	Stderr   string
}

// CommandStatus is whether a command still runs.
type CommandStatus string

// CommandLost means that nobody saw it end, so there is no exit code.
const (
	CommandRunning CommandStatus = "running"
	CommandExited  CommandStatus = "exited"
	CommandLost    CommandStatus = "lost"
)

// CommandInfo is a command as the API describes it, with the last 64 KiB of each
// output stream.
type CommandInfo struct {
	ID     string        `json:"execId"`
	Status CommandStatus `json:"status"`
	// ExitCode is -1 unless Status is [CommandExited].
	ExitCode int    `json:"exitCode"`
	Stdout   string `json:"stdout"`
	Stderr   string `json:"stderr"`
}

// UnmarshalJSON reads what the API sends, which has null for no exit code.
func (c *CommandInfo) UnmarshalJSON(data []byte) error {
	type plain CommandInfo
	info := plain{ExitCode: -1}
	if err := json.Unmarshal(data, &info); err != nil {
		return err
	}
	*c = CommandInfo(info)
	return nil
}

// Signal is what to send to a process.
type Signal string

// The signals you can send. A process can handle SIGTERM and SIGINT and go on.
const (
	SIGTERM Signal = "SIGTERM"
	SIGINT  Signal = "SIGINT"
	SIGKILL Signal = "SIGKILL"
)

// FileType is what a path is, or what it links to.
type FileType string

// TypeOther is a device, a socket, or a link to nothing.
const (
	TypeFile      FileType = "file"
	TypeDirectory FileType = "directory"
	TypeOther     FileType = "other"
)

// FileInfo is something on a sandbox's disk. For a link, all but Name, Path and
// LinkTarget describes what it points to.
type FileInfo struct {
	Name string `json:"name"`
	// Path is absolute.
	Path string   `json:"path"`
	Type FileType `json:"type"`
	// Size is in bytes. 0 unless it is a file.
	Size int64 `json:"size"`
	// Mode is its permissions in octal, such as "0644".
	Mode       string    `json:"mode"`
	ModifiedAt time.Time `json:"modifiedAt"`
	// LinkTarget is where it points, if it is a symbolic link.
	LinkTarget string `json:"linkTarget"`
}

// DirectoryListing is what is in a directory.
type DirectoryListing struct {
	Path string `json:"path"`
	// Entries are sorted by name.
	Entries []FileInfo `json:"entries"`
	// Truncated says whether there is more than these 10,000 entries.
	Truncated bool `json:"truncated"`
}

// System is what a sandbox's machine is doing.
type System struct {
	CPU    CPU   `json:"cpu"`
	Memory Space `json:"memory"`
	Disk   Space `json:"disk"`
	// UptimeSeconds is how long it has run since it started or resumed.
	UptimeSeconds float64 `json:"uptimeSeconds"`
	// ProcessCount is how many processes there are.
	ProcessCount int `json:"processCount"`
	// Processes are the busiest first, at most 500.
	Processes []Process `json:"processes"`
	// Ports are the TCP ports that something listens on.
	Ports []ListeningPort `json:"ports"`
}

// CPU is a machine's processors.
type CPU struct {
	// Count is its vCPUs.
	Count int `json:"count"`
	// Percent is how busy they are. 100 is all of them together.
	Percent float64 `json:"percent"`
}

// Space is memory or disk.
type Space struct {
	TotalBytes int64 `json:"totalBytes"`
	UsedBytes  int64 `json:"usedBytes"`
}

// Process is a process in a sandbox.
type Process struct {
	PID int `json:"pid"`
	// ParentPID is the process that started it.
	ParentPID int    `json:"parentPid"`
	User      string `json:"user"`
	// Command is its command line. A very long one is cut off.
	Command string `json:"command"`
	// CPUPercent is 100 for one vCPU, so it can be more than that.
	CPUPercent  float64   `json:"cpuPercent"`
	MemoryBytes int64     `json:"memoryBytes"`
	StartedAt   time.Time `json:"startedAt"`
}

// ListeningPort is a TCP port that something in a sandbox listens on.
type ListeningPort struct {
	Port int `json:"port"`
	// LocalOnly says that it only listens on localhost. A preview can't reach it
	// then.
	LocalOnly bool `json:"localOnly"`
	// PID is the process that listens. 0 if that can't be told.
	PID int `json:"pid"`
}

// PreviewAccess is who can open a preview URL.
type PreviewAccess string

// AccessWorkspace is the signed-in members of your workspace, and AccessLink
// anyone who has the URL. AccessPrivate is one person, and can only be chosen in
// the dashboard.
const (
	AccessWorkspace PreviewAccess = "workspace"
	AccessLink      PreviewAccess = "link"
	AccessPrivate   PreviewAccess = "private"
)

// PreviewHost is what a server in a sandbox gets as the Host header.
type PreviewHost string

// HostLocalhost, with the port, is what dev servers accept. HostPublic is the
// URL's own host, for a server that checks signatures over its URL.
const (
	HostLocalhost PreviewHost = "localhost"
	HostPublic    PreviewHost = "public"
)

// Preview is a port of a sandbox with a URL.
type Preview struct {
	Port   int           `json:"port"`
	Access PreviewAccess `json:"access"`
	// OwnerID is the user that a private preview is for.
	OwnerID string      `json:"ownerId"`
	Host    PreviewHost `json:"host"`
	// Background says whether its open WebSockets keep the sandbox from pausing
	// only while something happens in them.
	Background bool `json:"background"`
	// URL is where to open it, until it is closed or the sandbox stops.
	URL string `json:"url"`
}

// Usage is what a workspace used this calendar month (UTC).
type Usage struct {
	Since time.Time `json:"since"`
	// VCPUSeconds is vCPUs times seconds, and so on.
	VCPUSeconds      float64 `json:"vcpuSeconds"`
	MemoryGBSeconds  float64 `json:"memoryGbSeconds"`
	StorageGBSeconds float64 `json:"storageGbSeconds"`
	// EgressBytes is what was sent to the Internet. Nil until it has been measured.
	EgressBytes *int64 `json:"egressBytes"`
	// Starts is how many sandboxes started.
	Starts int `json:"starts"`
	// Sandboxes is one page of them, the most compute first.
	Sandboxes []SandboxUsage `json:"sandboxes"`
	PageSize  int            `json:"pageSize"`
	// Total is how many there are on all pages.
	Total int `json:"total"`
}

// SandboxUsage is what one sandbox used.
type SandboxUsage struct {
	ID              string  `json:"id"`
	Name            string  `json:"name"`
	VCPUSeconds     float64 `json:"vcpuSeconds"`
	MemoryGBSeconds float64 `json:"memoryGbSeconds"`
}

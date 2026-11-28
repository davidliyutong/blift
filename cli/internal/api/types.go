package api

// Object shapes from docs/API.md. Timestamps are unix milliseconds, sizes are bytes.

type User struct {
	ID          string  `json:"id"`
	Username    string  `json:"username"`
	Email       *string `json:"email"`
	DisplayName *string `json:"display_name"`
	Role        string  `json:"role"`
	QuotaBytes  int64   `json:"quota_bytes"`
	UsedBytes   int64   `json:"used_bytes"`
	TOTPEnabled bool    `json:"totp_enabled"`
	HasPassword bool    `json:"has_password"`
	OIDCLinked  bool    `json:"oidc_linked"`
	CreatedAt   int64   `json:"created_at"`
}

type UserRef struct {
	ID          string  `json:"id"`
	Username    string  `json:"username"`
	DisplayName *string `json:"display_name"`
	Email       *string `json:"email,omitempty"` // only in member / user search responses
}

type Project struct {
	ID              string  `json:"id"`
	Name            string  `json:"name"`
	Description     string  `json:"description"`
	Owner           UserRef `json:"owner"`
	Role            string  `json:"role"`
	StorageID       string  `json:"storage_id"`
	StorageName     string  `json:"storage_name"`
	StorageLocation string  `json:"storage_location"` // the backend's location label, "" when not set
	StorageStatus   string  `json:"storage_status"`   // "active" | "disabled" (temporarily unavailable)
	UsedBytes       int64   `json:"used_bytes"`
	BlobCount       int64   `json:"blob_count"`
	WebDAVEnabled   bool    `json:"webdav_enabled"`
	WebDAVURL       string  `json:"webdav_url"`
	CreatedAt       int64   `json:"created_at"`
	UpdatedAt       int64   `json:"updated_at"`
}

type Member struct {
	User      UserRef `json:"user"`
	Role      string  `json:"role"`
	CreatedAt int64   `json:"created_at"`
}

type Storage struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Provider  string `json:"provider"`
	Location  string `json:"location"` // display label such as "Singapore"; "" when not set
	IsDefault bool   `json:"is_default"`
}

// Blob is a file, or a directory (Kind "dir", size 0).
type Blob struct {
	ID            string   `json:"id"`
	ProjectID     string   `json:"project_id"`
	Kind          string   `json:"kind"`      // "file" | "dir"
	ParentID      *string  `json:"parent_id"` // the directory it is in; nil = the project's root
	Name          string   `json:"name"`
	Path          string   `json:"path"` // its path in the project ("docs/a.pdf")
	Size          int64    `json:"size"`
	ContentType   string   `json:"content_type"`
	Uploader      *UserRef `json:"uploader"`
	ViaInbox      bool     `json:"via_inbox"` // uploaded anonymously through an upload link
	DownloadCount int64    `json:"download_count"`
	CreatedAt     int64    `json:"created_at"`
	UpdatedAt     int64    `json:"updated_at"`
}

// BlobPage is one page of a project listing. Total is only reported for the first page.
// DirInfo is what a directory listing says about the directory (ID nil, Path "" = the root).
type DirInfo struct {
	ID      *string `json:"id"`
	Path    string  `json:"path"`
	Parents []struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"parents"`
}

type BlobPage struct {
	Dir        *DirInfo `json:"dir"` // directory listings only
	Blobs      []Blob   `json:"blobs"`
	Total      *int     `json:"total"`
	NextCursor string   `json:"next_cursor"`
}

type Share struct {
	ID            string  `json:"id"`
	Token         string  `json:"token"`
	URL           string  `json:"url"`
	Mode          string  `json:"mode"` // "download" | "upload" (an inbox: anyone with the link can add files)
	ProjectID     string  `json:"project_id"`
	ProjectName   string  `json:"project_name"`
	BlobID        *string `json:"blob_id"` // the shared file or directory; nil = the whole project
	BlobName      *string `json:"blob_name"`
	BlobKind      *string `json:"blob_kind"` // "file" | "dir"
	BlobPath      *string `json:"blob_path"`
	DownloadURL   *string `json:"download_url"` // direct link for wget/curl; single-file shares only
	HasPassword   bool    `json:"has_password"`
	ExpiresAt     *int64  `json:"expires_at"`
	MaxDownloads  *int64  `json:"max_downloads"`
	DownloadCount int64   `json:"download_count"`
	// Upload links: limits on files and their total size (nil = none), and what came in so far.
	MaxUploads     *int64  `json:"max_uploads"`
	MaxUploadBytes *int64  `json:"max_upload_bytes"`
	UploadCount    int64   `json:"upload_count"`
	UploadBytes    int64   `json:"upload_bytes"`
	ViewCount      int64   `json:"view_count"`
	Creator        UserRef `json:"creator"`
	CreatedAt      int64   `json:"created_at"`
}

type CreateShare struct {
	ProjectID      string `json:"project_id"`
	Mode           string `json:"mode,omitempty"` // "" = download
	BlobID         string `json:"blob_id,omitempty"`
	Password       string `json:"password,omitempty"`
	ExpiresIn      int64  `json:"expires_in,omitempty"` // seconds; 0 = never
	MaxDownloads   int64  `json:"max_downloads,omitempty"`
	MaxUploads     int64  `json:"max_uploads,omitempty"`
	MaxUploadBytes int64  `json:"max_upload_bytes,omitempty"`
}

type PublicShare struct {
	Share struct {
		Token         string `json:"token"`
		Mode          string `json:"mode"` // "download" | "upload"
		Kind          string `json:"kind"` // "blob" | "dir" | "project"
		Name          string `json:"name"`
		HasPassword   bool   `json:"has_password"`
		Locked        bool   `json:"locked"`
		ExpiresAt     *int64 `json:"expires_at"`
		MaxDownloads  *int64 `json:"max_downloads"`
		DownloadCount int64  `json:"download_count"`
		Creator       string `json:"creator"`
		CreatedAt     int64  `json:"created_at"`
		FileCount     *int64 `json:"file_count,omitempty"`
		TotalBytes    *int64 `json:"total_bytes,omitempty"`
		// Upload links: the project's description and what the link still takes.
		Description    string `json:"description,omitempty"`
		MaxUploads     *int64 `json:"max_uploads,omitempty"`
		UploadCount    int64  `json:"upload_count,omitempty"`
		MaxUploadBytes *int64 `json:"max_upload_bytes,omitempty"`
		UploadBytes    int64  `json:"upload_bytes,omitempty"`
	} `json:"share"`
	Blobs      []PublicBlob `json:"blobs,omitempty"`
	NextCursor string       `json:"next_cursor,omitempty"`
}

type PublicBlob struct {
	ID          string `json:"id"`
	Kind        string `json:"kind"` // "file" | "dir"; "" from servers without directories
	Name        string `json:"name"`
	Path        string `json:"path"` // relative to what is shared
	Size        int64  `json:"size"`
	ContentType string `json:"content_type"`
	CreatedAt   int64  `json:"created_at"`
}

type SignedURL struct {
	URL       string `json:"url"`
	ExpiresAt int64  `json:"expires_at"`
}

type UploadRequest struct {
	Name        string `json:"name"`
	Size        int64  `json:"size"`
	ContentType string `json:"content_type"`
	Overwrite   bool   `json:"overwrite"`
	ParentID    string `json:"parent_id,omitempty"` // the directory it goes into; "" = the project's root
}

type UploadInit struct {
	BlobID    string `json:"blob_id"`
	Mode      string `json:"mode"` // "single" | "multipart"
	URL       string `json:"url"`
	PartSize  int64  `json:"part_size"`
	PartCount int    `json:"part_count"`
	ExpiresAt int64  `json:"expires_at"`
}

type Part struct {
	PartNumber int    `json:"part_number"`
	ETag       string `json:"etag"`
}

// ShareUploadInit starts an upload through an upload link (inbox); the later calls of that upload
// send UploadToken.
type ShareUploadInit struct {
	UploadInit
	UploadToken string `json:"upload_token"`
}

// ShareUploaded is a file received through an upload link; Name is its final name (a name that
// is taken gets a number).
type ShareUploaded struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
}

type CLILogin struct {
	DeviceCode              string `json:"device_code"`
	UserCode                string `json:"user_code"`
	VerificationURL         string `json:"verification_url"`
	VerificationURLComplete string `json:"verification_url_complete"`
	Interval                int    `json:"interval"`
	ExpiresIn               int    `json:"expires_in"`
}

type LoginResult struct {
	Token string      `json:"token"`
	User  User        `json:"user"`
	Scope *TokenScope `json:"scope"` // nil = full access
}

// TokenScope is what a limited CLI login may do (see "Token scopes" in docs/API.md): the listed
// projects with an access level each, and Others for every other project. nil = full access.
type TokenScope struct {
	Projects []ScopeGrant `json:"projects"`
	Others   string       `json:"others"` // "none", "read", "write" or "manage"
}

type ScopeGrant struct {
	ProjectID     string  `json:"project_id"`
	Access        string  `json:"access"` // "read", "write" or "manage"
	ProjectName   *string `json:"project_name"`   // nil: the project is gone
	OwnerUsername *string `json:"owner_username"`
}

//! Unified service request/response surface shared by every host adapter.

use std::marker::PhantomData;

use super::*;
use serde::de::{self, IgnoredAny, MapAccess, Visitor};
use serde::ser::SerializeStruct;
use serde_json::value::RawValue;
use serde_json::Value;

/// JSON payload for service responses exported to TypeScript as `unknown` objects.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(transparent)]
pub struct JsonDocument(
    #[cfg_attr(feature = "typescript", ts(type = "Record<string, unknown>"))] pub Value,
);

/// A JSON object sent as the text it was read as: a host that only relays it
/// never builds its tree. Deserializing (tests, Rust clients) parses it once.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(transparent)]
pub struct RawJson(
    #[cfg_attr(feature = "typescript", ts(type = "Record<string, unknown>"))]
    pub  Box<serde_json::value::RawValue>,
);

impl<'de> Deserialize<'de> for RawJson {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        // Tagged enums buffer their content, which a `RawValue` cannot read
        // from, so the value is parsed and written back.
        let value = Value::deserialize(deserializer)?;
        serde_json::value::to_raw_value(&value)
            .map(Self)
            .map_err(serde::de::Error::custom)
    }
}

/// The request domains a host answers, fixed when the host is compiled.
///
/// [`Request::decode_served`] and [`Response::encode_served`] link the serde
/// code of these domains only. The derived impls link every domain, about
/// 0.4 MB of unused code in each browser artifact.
pub trait ServedDomains {
    const DOMAINS: &'static [Domain];
}

/// Where a request body is read from. Both sources deserialize through the
/// same `serde_json` reader, so each body type is compiled once.
enum BodySource<'a, 'de, A> {
    /// The value under the envelope reader's cursor.
    Next(&'a mut A),
    /// A body that preceded its `domain` tag.
    Deferred(&'de RawValue),
}

impl<'de, A: MapAccess<'de>> BodySource<'_, 'de, A> {
    fn read<T: Deserialize<'de>>(self) -> Result<T, A::Error> {
        match self {
            Self::Next(map) => map.next_value(),
            Self::Deferred(raw) => {
                serde_json::from_slice(raw.get().as_bytes()).map_err(de::Error::custom)
            }
        }
    }
}

/// A decoded request, or the domain `S` does not serve.
struct ServedRequest<S>(Result<Request, Domain>, PhantomData<S>);

impl<'de, S: ServedDomains> Deserialize<'de> for ServedRequest<S> {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        enum Key {
            Domain,
            Request,
            #[serde(other)]
            Other,
        }

        struct EnvelopeVisitor<S>(PhantomData<S>);
        impl<'de, S: ServedDomains> Visitor<'de> for EnvelopeVisitor<S> {
            type Value = ServedRequest<S>;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a service request envelope")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut domain = None;
                let mut deferred = None;
                let mut request = None;
                while let Some(key) = map.next_key()? {
                    match key {
                        Key::Domain if domain.is_some() => {
                            return Err(de::Error::duplicate_field("domain"));
                        }
                        Key::Domain => domain = Some(map.next_value::<Domain>()?),
                        Key::Request if request.is_some() || deferred.is_some() => {
                            return Err(de::Error::duplicate_field("request"));
                        }
                        Key::Request => match domain {
                            Some(domain) => {
                                request = Some(Request::read_body::<S, A>(
                                    domain,
                                    BodySource::Next(&mut map),
                                )?);
                            }
                            None => deferred = Some(map.next_value()?),
                        },
                        Key::Other => {
                            map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                let domain = domain.ok_or_else(|| de::Error::missing_field("domain"))?;
                let request = match (request, deferred) {
                    (Some(request), _) => request,
                    (None, Some(raw)) => {
                        Request::read_body::<S, A>(domain, BodySource::Deferred(raw))?
                    }
                    (None, None) => return Err(de::Error::missing_field("request")),
                };
                Ok(ServedRequest(request, PhantomData))
            }
        }

        deserializer.deserialize_map(EnvelopeVisitor(PhantomData))
    }
}

/// Serializes like [`Response`], for a response of a domain in `S`.
struct ServedResponse<'a, S>(&'a Response, PhantomData<S>);

impl Request {
    /// Decode a request frame for a host that serves only `S`. A request of
    /// another domain yields that domain, and its body is not read.
    pub fn decode_served<S: ServedDomains>(
        frame: &[u8],
    ) -> Result<Result<Self, Domain>, frame::FrameError> {
        frame::decode::<ServedRequest<S>>(frame).map(|request| request.0)
    }
}

impl Response {
    /// Encode a response frame for a host that serves only `S`; a response of
    /// another domain is an error.
    pub fn encode_served<S: ServedDomains>(&self) -> Result<Vec<u8>, frame::FrameError> {
        frame::encode(&ServedResponse::<S>(self, PhantomData))
    }
}

/// Declare domain envelopes and their wire route registry together. Adding a
/// domain cannot leave Request, Response and SERVICE_ROUTES out of sync.
macro_rules! service_domains {
    ($($domain:ident($request:ident => $response:ident) => $wire:literal,)+) => {
        #[derive(Debug, Clone, Serialize, Deserialize)]
        #[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
        #[serde(tag = "domain", content = "request", rename_all = "camelCase")]
        pub enum Request { $($domain($request),)+ }

        #[derive(Debug, Clone, Serialize, Deserialize)]
        #[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
        #[serde(tag = "domain", content = "response", rename_all = "camelCase")]
        pub enum Response { $($domain($response),)+ }

        /// Every domain's route table keyed by the wire `domain` tag.
        pub const SERVICE_ROUTES: &[(&str, Routes)] = &[
            $(($wire, $request::ROUTES),)+
        ];

        /// The `domain` tag of a service envelope.
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
        #[serde(rename_all = "camelCase")]
        pub enum Domain { $($domain,)+ }

        impl Domain {
            pub const ALL: &'static [Domain] = &[$(Domain::$domain,)+];
        }

        impl Request {
            fn read_body<'de, S: ServedDomains, A: MapAccess<'de>>(
                domain: Domain,
                body: BodySource<'_, 'de, A>,
            ) -> Result<Result<Request, Domain>, A::Error> {
                match domain {
                    $(Domain::$domain if const { Domain::$domain.served_by(S::DOMAINS) } => {
                        body.read().map(|body| Ok(Request::$domain(body)))
                    })+
                    _ => body.read::<IgnoredAny>().map(|_| Err(domain)),
                }
            }
        }

        impl<S: ServedDomains> Serialize for ServedResponse<'_, S> {
            fn serialize<Z: serde::Serializer>(&self, serializer: Z) -> Result<Z::Ok, Z::Error> {
                match self.0 {
                    $(Response::$domain(body)
                        if const { Domain::$domain.served_by(S::DOMAINS) } =>
                    {
                        let mut envelope = serializer.serialize_struct("Response", 2)?;
                        envelope.serialize_field("domain", $wire)?;
                        envelope.serialize_field("response", body)?;
                        envelope.end()
                    })+
                    _ => Err(serde::ser::Error::custom(
                        "response of a domain this host does not serve",
                    )),
                }
            }
        }
    };
}

service_domains! {
    Project(ProjectRequest => ProjectResponse) => "project",
    Fs(FsRequest => FsResponse) => "fs",
    Search(SearchRequest => SearchResponse) => "search",
    Build(BuildRequest => BuildResponse) => "build",
    World(WorldRequest => WorldResponse) => "world",
    Git(GitRequest => GitResponse) => "git",
    Language(LanguageRequest => LanguageResponse) => "language",
    Hub(HubRequest => HubResponse) => "hub",
    Debugger(DebuggerRequest => DebuggerResponse) => "debugger",
    ContentLog(ContentLogRequest => ContentLogResponse) => "contentLog",
    Lint(LintRequest => LintResponse) => "lint",
    Knowledge(KnowledgeRequest => KnowledgeResponse) => "knowledge",
    Bds(BdsRequest => BdsResponse) => "bds",
    Vanilla(VanillaRequest => VanillaResponse) => "vanilla",
    Storage(StorageRequest => StorageResponse) => "storage",
    Draft(DraftRequest => DraftResponse) => "draft",
}

impl Domain {
    const fn served_by(self, domains: &[Domain]) -> bool {
        let mut index = 0;
        while index < domains.len() {
            if domains[index] as u8 == self as u8 {
                return true;
            }
            index += 1;
        }
        false
    }
}

/// Push events from a service to its host (progress, diagnostics, etc.).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Event {
    BuildProgress { progress: BuildProgress },
    Log { level: String, message: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ProjectResponse {
    Scaffolded(ScaffoldResult),
    ScaffoldLibrary(ScaffoldLibraryResult),
    Config(IdeProjectConfigSnapshot),
    Capabilities(SalpCapabilities),
    Version { version: String },
    ProtocolInfo(ProtocolInfo),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum FsResponse {
    Entries {
        entries: Vec<FsEntry>,
    },
    Paths {
        paths: Vec<String>,
    },
    Text {
        contents: String,
    },
    Bytes {
        #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
        contents: Blob,
    },
    Exists {
        exists: bool,
    },
    Empty,
    Mcaddon {
        #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
        archive: Blob,
    },
    Mctemplate {
        #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
        archive: Blob,
    },
    Mcworld {
        #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
        archive: Blob,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SearchRequest {
    OpenSession { root_path: String },
    SearchSession(SearchSessionRequest),
    CloseSession(SessionIdRequest),
    Search(SearchProjectRequest),
    PlanReplace(SearchReplaceRequest),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SearchResponse {
    SessionOpened {
        session_id: String,
    },
    Empty,
    Matches {
        matches: SearchMatchColumns,
    },
    Replacements {
        replacements: Vec<SourceReplacement>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BuildCommitRequest {
    pub session_id: BuildSessionId,
    pub permit: CommitPermit,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BuildSessionModeRequest {
    pub session_id: BuildSessionId,
    pub mode: BuildMode,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BuildSessionProfileRequest {
    pub session_id: BuildSessionId,
    /// Build profile; `dev` when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub profile: Option<String>,
    /// Target names or folders replacing the profile's targets.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub targets: Option<Vec<String>>,
    /// Packs the next successful build may replace, as in [`BuildOptions::overwrite`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub overwrite: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ProjectBytesWriteRequest {
    pub root_path: String,
    pub path: String,
    #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
    pub contents: Blob,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ProjectFileWrite {
    pub path: String,
    #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
    pub contents: Blob,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ProjectFilesWriteRequest {
    pub root_path: String,
    pub files: Vec<ProjectFileWrite>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
// Responses are moved once across the service boundary; boxing would ripple through the
// generated accessors for no measurable gain.
#[allow(clippy::large_enum_variant)]
pub enum BuildResponse {
    SessionOpened(BuildSessionOpened),
    SourceDelta(SourceDelta),
    Stats(BuildStats),
    Exported(ExportResult),
    DependencyGraph(BuildDependencyGraph),
    Prepared {
        stats: BuildStats,
        permit: CommitPermit,
    },
    Empty,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum WorldRequest {
    List(WorldProjectRequest),
    ListConfigured(WorldProjectRequest),
    ListInstalled,
    DeleteConfigured(WorldProjectPathRequest),
    DeleteInstalled(WorldPathRequest),
    CreateLevelDat(WorldLevelDatRequest),
    PlanSync(WorldSyncPlanRequest),
    ExecuteSync(WorldSyncExecuteRequest),
    ListMinecraftInstalls,
    ReadMachineSettings,
    WriteMachineSettings(MachineSettings),
    LoadIcon(WorldProjectPathRequest),
    OpenSession(WorldProjectPathRequest),
    DescribeDimension(SessionDimensionRequest),
    ListRegionOccupancy(SessionRequest<WorldRegionOccupancyRequest>),
    ListChunks(SessionDimensionRequest),
    LoadChunks(SessionRequest<WorldChunkRequest>),
    LoadRegions(SessionRequest<WorldRegionRequest>),
    CancelChunkLoads(SessionGenerationRequest),
    ApplyEdits(WorldSessionEditsRequest),
    ReadBlocks(WorldBlockReadRequest),
    SaveSession(SessionIdRequest),
    RevertSession(SessionIdRequest),
    CloseSession(SessionIdRequest),
    /// Binary payloads are uploaded out of band and consumed once.
    OpenStructureSession {
        #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
        contents: Blob,
    },
    SaveStructureSession(SessionIdRequest),
    ParseStructure {
        #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
        contents: Blob,
    },
    CreateStructure(StructureCreateRequest),
    ApplyStructureEdits {
        #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
        contents: Blob,
        edits: Vec<StructureEditInput>,
    },
    ApplyStructureSessionEdits(StructureSessionEditsRequest),
    ReadStructureSessionBlocks(StructureSessionReadRequest),
    LoadStructureSessionRegions(StructureSessionRegionsRequest),
    UndoStructureSession(SessionIdRequest),
    RedoStructureSession(SessionIdRequest),
    ResizeStructureSession(StructureSessionResizeRequest),
    CloseStructureSession(SessionIdRequest),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum WorldResponse {
    Worlds(WorldsList),
    Entries {
        entries: Vec<WorldEntry>,
    },
    Empty,
    LevelDatCreated {
        #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
        contents: Blob,
    },
    SyncPlan(SyncPlan),
    MinecraftInstalls {
        installs: Vec<MinecraftInstall>,
    },
    MachineSettings(MachineSettings),
    Icon {
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        icon: Option<WorldIconDto>,
    },
    SessionOpened(WorldSessionOpen),
    Dimension(WorldDimensionDescriptor),
    Occupancy {
        occupancy: Vec<WorldRegionOccupancy>,
    },
    ChunkSummaries {
        summaries: Vec<WorldChunkSummary>,
    },
    /// Encoded chunk or region meshes, decoded in a worker.
    PreviewMeshes {
        #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
        meshes: Blob,
    },
    EditSummary(WorldEditSummary),
    BlockRead(WorldBlockReadResult),
    Saved {
        revision: u32,
    },
    Structure(StructurePreviewWire<BlockDefinition>),
    StructureBytes {
        #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
        contents: Blob,
    },
    StructureSession(McStructureSessionOpen),
    /// An encoded structure scene snapshot or patch.
    StructureScene {
        #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
        scene: Blob,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum GitRequest {
    Status(ProjectRootRequest),
    Init(ProjectRootRequest),
    Diff(GitDiffRequest),
    /// The index text of one file, for editors comparing against it.
    IndexText(GitIndexTextRequest),
    Stage(GitPathRequest),
    Unstage(GitPathRequest),
    ApplySelection(GitSelectionRequest),
    ResolveConflict(GitResolveRequest),
    Merge(GitSequenceRequest),
    Rebase(GitSequenceRequest),
    Discard(GitPathRequest),
    Commit(GitCommitRequest),
    Branches(ProjectRootRequest),
    CheckoutBranch(GitBranchRequest),
    CreateBranch(GitBranchRequest),
    DeleteBranch(GitBranchRequest),
    History(GitHistoryRequest),
    Remotes(ProjectRootRequest),
    Fetch(ProjectRootRequest),
    Pull(ProjectRootRequest),
    Push(ProjectRootRequest),
    PublishPlan(GitPublishPlanRequest),
    Publish(GitPublishRequest),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum GitResponse {
    Status(GitStatus),
    Empty,
    Diff(GitDiff),
    /// `None` when the index has no text for the path (absent, binary or not UTF-8).
    IndexText {
        text: Option<String>,
    },
    Operation(GitOperationResult),
    Branches {
        branches: Vec<GitBranch>,
    },
    History {
        entries: Vec<GitHistoryEntry>,
    },
    Remotes {
        remotes: Vec<GitRemote>,
    },
    PublishPlan(GitPublishPlan),
    Publish {
        outcome: GitPublishOutcome,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum LanguageRequest {
    OpenSession(LspOpenRequest),
    AwaitWorkspaceSeed(SessionIdRequest),
    SendMessages(LspSendRequest),
    PollDiagnostics(LspPollRequest),
    /// Long-poll: resolves once background analysis has messages to deliver,
    /// or immediately with `pending: false` when nothing is left.
    AwaitMessages(SessionIdRequest),
    Query(LspQueryRequest),
    ApplyWorkspaceFileChange(LspFileChangeRequest),
    ApplyWorkspaceFileChanges(LspFileChangesRequest),
    SetWorkspaceSnapshot(LspSnapshotRequest),
    DisposeSession(SessionIdRequest),
    ClassifyFiles(ClassifyFilesRequest),
    ParseJsonc(SourceRequest),
    /// Format a file as its project indents JSON, without opening a session.
    FormatSource(FormatSourceRequest),
    ParseTextureSet(SourceRequest),
    VanillaBlockModels,
    FeatureView,
    /// Assemble a jigsaw preview from the session index, off its actor.
    AssembleJigsaw(JigsawPreviewRequest),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum LanguageResponse {
    SessionOpened(LspSessionOpen),
    Empty,
    Messages(LspMessageBatch),
    Diagnostics(LspMessageBatch),
    QueryResult {
        result: LanguageQueryResult,
    },
    /// One catalog ID per requested file, in request order.
    Classifications {
        kinds: Vec<Option<String>>,
    },
    /// Bedrock entity geometry for vanilla non-cube blocks, keyed by model
    /// name: `geometries` are the placed-block shapes, `templates` pair a
    /// geometry with its default texture slots.
    BlockModels {
        geometries: RawJson,
        templates: RawJson,
    },
    FeatureView {
        file_types: BTreeMap<String, FeatureViewPresentation>,
    },
    Json {
        value: JsonDocument,
    },
    /// A parsed JSONC document as its `salp_json` arena buffer, without the
    /// source the caller already holds. `@salpland/protocol`'s
    /// `openJsonBuffer(buffer, source)` reads it lazily.
    JsonBuffer {
        #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
        buffer: Blob,
    },
    /// The formatted text; absent for a file without a formatter.
    Formatted {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "typescript", ts(optional))]
        text: Option<String>,
    },
    Jigsaw(JigsawPreviewResult<StructurePreviewWire<BlockDefinition>>),
}

/// Authored presentation for a classified Bedrock file.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct FeatureViewPresentation {
    pub category: String,
    pub group: String,
    pub label: String,
    pub folder_label: String,
    pub show_file_name: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum HubRequest {
    ListRecent,
    SaveRecent(SaveRecentProjectRequest),
    RemoveRecent(IdRequest),
    ListLibraries,
    SaveLibrary(SaveNativeProjectLibraryRequest),
    RemoveLibrary(IdRequest),
    ListFavorites,
    SetFavorite(ProjectFavoriteRequest),
    ScaffoldCatalog,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum HubResponse {
    Recent {
        projects: Vec<RecentProject>,
    },
    Libraries {
        libraries: Vec<NativeProjectLibrary>,
    },
    Favorites {
        paths: Vec<String>,
    },
    Catalog(ScaffoldCatalog),
    Empty,
}

/// Declares which response variant(s) answer each request variant of a domain.
///
/// The `match` is exhaustive, so a request variant without a route does not
/// compile, and `matches!` names every response variant, so routing to a
/// variant that does not exist does not compile either. The same table is
/// exported to TypeScript as `SERVICE_ROUTES`, which types the client.
/// `(request variant, accepted response variants)` pairs of one domain.
pub type Routes = &'static [(&'static str, &'static [&'static str])];

macro_rules! routes {
    ($request:ident => $response:ident { $($req:ident => $($resp:ident)|+,)+ }) => {
        impl $request {
            /// `(request variant, response variants)` in declaration order.
            pub const ROUTES: Routes =
                &[$((stringify!($req), &[$(stringify!($resp)),+])),+];

            /// Whether `response` is a declared answer to this request.
            pub fn expects(&self) -> fn(&$response) -> bool {
                match self {
                    $(Self::$req { .. } => |response| matches!(response, $($response::$resp { .. })|+),)+
                }
            }
        }
    };
}

/// An in-process request whose response payload is fixed by the route declaration.
/// Hosts retain the same wire dispatch entry point; native callers avoid envelope matching.
pub struct TypedRequest<T> {
    request: Request,
    decode: fn(Response) -> Result<T, Box<Response>>,
}

impl<T> TypedRequest<T> {
    pub async fn dispatch<F: std::future::Future<Output = Result<Response, HostError>>>(
        self,
        handle: impl FnOnce(Request) -> F,
    ) -> Result<T, HostError> {
        (self.decode)(handle(self.request).await?).map_err(|response| {
            HostError::new(
                ErrorCode::Internal,
                format!("service answered with an unexpected response: {response:?}"),
            )
        })
    }
}

macro_rules! route_payload_type {
    (()) => { () };
    (($ty:ty)) => { $ty };
    ({ $($field:ident: $ty:ty),+ }) => { ($($ty,)+) };
}

macro_rules! route_payload {
    ($value:expr, $domain:ident, $response:ident, $variant:ident, ()) => {
        match $value { Response::$domain($response::$variant) => Ok(()), other => Err(Box::new(other)) }
    };
    ($value:expr, $domain:ident, $response:ident, $variant:ident, ($ty:ty)) => {
        match $value { Response::$domain($response::$variant(value)) => Ok(value), other => Err(Box::new(other)) }
    };
    ($value:expr, $domain:ident, $response:ident, $variant:ident, { $($field:ident: $ty:ty),+ }) => {
        match $value { Response::$domain($response::$variant { $($field,)+ }) => Ok(($($field,)+)), other => Err(Box::new(other)) }
    };
}

macro_rules! route_request {
    ($request:ident, $variant:ident) => {
        $request::$variant
    };
    ($request:ident, $variant:ident, $input:ty, $body:ident) => {
        $request::$variant($body)
    };
}

/// Generate native request constructors alongside the authoritative response route.
macro_rules! typed_routes {
    ($domain:ident: $request:ident => $response:ident {
        $($variant:ident $(($input:ty))? as $method:ident => $answer:ident $payload:tt,)+
    }) => {
        #[derive(Debug, Clone, Serialize, Deserialize)]
        #[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
        #[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
        pub enum $request { $($variant $(($input))?,)+ }

        routes!($request => $response { $($variant => $answer,)+ });
        impl $request {
            $(pub fn $method($(body: $input)?) -> TypedRequest<route_payload_type!($payload)> {
                TypedRequest {
                    request: Request::$domain(route_request!($request, $variant $(, $input, body)?)),
                    decode: |value| route_payload!(value, $domain, $response, $answer, $payload),
                }
            })+
        }
    };
}

typed_routes!(Project: ProjectRequest => ProjectResponse {
    Scaffold(ProjectScaffoldRequest) as scaffold => Scaffolded(ScaffoldResult),
    ScaffoldLibrary(ProjectLibraryScaffoldRequest) as scaffold_library => ScaffoldLibrary(ScaffoldLibraryResult),
    ParseConfig(SourceRequest) as parse_config => Config(IdeProjectConfigSnapshot),
    Capabilities as capabilities => Capabilities(SalpCapabilities),
    Version as version => Version { version: String },
    ProtocolInfo as protocol_info => ProtocolInfo(ProtocolInfo),
});

typed_routes!(Fs: FsRequest => FsResponse {
    ListEntries(ProjectPathRequest) as list_entries => Entries { entries: Vec<FsEntry> },
    DiscoverFiles(ProjectRootRequest) as discover_files => Paths { paths: Vec<String> },
    ReadText(ProjectPathRequest) as read_text => Text { contents: String },
    ReadBytes(ProjectPathRequest) as read_bytes => Bytes { contents: Blob },
    WriteText(ProjectWriteRequest) as write_text => Empty(),
    // Write a new file. If `exists`, something was there, and it stays as it is.
    CreateFile(ProjectWriteRequest) as create_file => Exists { exists: bool },
    WriteBytes(ProjectBytesWriteRequest) as write_bytes => Empty(),
    WriteFiles(ProjectFilesWriteRequest) as write_files => Empty(),
    CreateDirectory(ProjectPathRequest) as create_directory => Empty(),
    RemovePath(ProjectPathRequest) as remove_path => Empty(),
    RenamePath(ProjectPathTransferRequest) as rename_path => Empty(),
    CopyPath(ProjectPathTransferRequest) as copy_path => Empty(),
    PathExists(ProjectPathRequest) as path_exists => Exists { exists: bool },
    ImportMcaddon(ProjectImportRequest) as import_mcaddon => Paths { paths: Vec<String> },
    // The packs of a folder without a config, which `AdoptPacks` makes a project of.
    FindPacks(ProjectRootRequest) as find_packs => Paths { paths: Vec<String> },
    AdoptPacks(ProjectAdoptRequest) as adopt_packs => Paths { paths: Vec<String> },
});

routes!(SearchRequest => SearchResponse {
    OpenSession => SessionOpened,
    SearchSession => Matches,
    CloseSession => Empty,
    Search => Matches,
    PlanReplace => Replacements,
});

typed_routes!(Build: BuildRequest => BuildResponse {
    Export(ExportRequest) as export => Exported(ExportResult),
    DependencyGraph(BuildSessionRequest) as dependency_graph => DependencyGraph(BuildDependencyGraph),
    OpenSession(BuildSessionOpenRequest) as open_session => SessionOpened(BuildSessionOpened),
    ApplyChanges(BuildSessionChangesRequest) as apply_changes => SourceDelta(SourceDelta),
    DisposeSession(BuildSessionRequest) as dispose_session => Empty(),
    // Follow the project's files (native hosts); `NextChanges` reports them.
    WatchSession(BuildWatchRequest) as watch_session => Empty(),
    // Wait for the next files changed by something else and tell the session.
    NextChanges(BuildSessionRequest) as next_changes => SourceDelta(SourceDelta),
    FlushSession(BuildSessionRequest) as flush_session => Empty(),
    CancelSession(BuildSessionRequest) as cancel_session => Empty(),
    BuildSession(BuildRunRequest) as build_session => Stats(BuildStats),
    PrepareSession(BuildRunRequest) as prepare_session => Prepared { stats: BuildStats, permit: CommitPermit },
    CommitSession(BuildCommitRequest) as commit_session => Stats(BuildStats),
    // Abandon publication while carrying unpublished outputs into the next prepare.
    AbandonPrepared(BuildSessionRequest) as abandon_prepared => Empty(),
    // Switch debug/production in place; the next build runs in the new mode.
    SetMode(BuildSessionModeRequest) as set_mode => Empty(),
    // Switch profile or targets in place; the next build publishes to the new destinations.
    SetProfile(BuildSessionProfileRequest) as set_profile => Empty(),
});

routes!(WorldRequest => WorldResponse {
    List => Worlds,
    ListConfigured => Entries,
    ListInstalled => Worlds,
    DeleteConfigured => Empty,
    DeleteInstalled => Empty,
    CreateLevelDat => LevelDatCreated,
    PlanSync => SyncPlan,
    ExecuteSync => SyncPlan,
    ListMinecraftInstalls => MinecraftInstalls,
    ReadMachineSettings => MachineSettings,
    WriteMachineSettings => MachineSettings,
    LoadIcon => Icon,
    OpenSession => SessionOpened,
    DescribeDimension => Dimension,
    ListRegionOccupancy => Occupancy,
    ListChunks => ChunkSummaries,
    LoadChunks => PreviewMeshes,
    LoadRegions => PreviewMeshes,
    CancelChunkLoads => Empty,
    ApplyEdits => EditSummary,
    ReadBlocks => BlockRead,
    SaveSession => Saved,
    RevertSession => Saved,
    CloseSession => Empty,
    OpenStructureSession => StructureSession,
    SaveStructureSession => StructureBytes,
    ParseStructure => Structure,
    CreateStructure => StructureBytes,
    ApplyStructureEdits => StructureBytes,
    ApplyStructureSessionEdits => StructureScene,
    ReadStructureSessionBlocks => BlockRead,
    LoadStructureSessionRegions => StructureScene | Empty,
    UndoStructureSession => StructureScene | Empty,
    RedoStructureSession => StructureScene | Empty,
    ResizeStructureSession => StructureScene,
    CloseStructureSession => Empty,
});

routes!(GitRequest => GitResponse {
    Status => Status,
    Init => Operation,
    Diff => Diff,
    IndexText => IndexText,
    Stage => Operation,
    Unstage => Operation,
    ApplySelection => Operation,
    ResolveConflict => Operation,
    Merge => Operation,
    Rebase => Operation,
    Discard => Operation,
    Commit => Operation,
    Branches => Branches,
    CheckoutBranch => Operation,
    CreateBranch => Operation,
    DeleteBranch => Operation,
    History => History,
    Remotes => Remotes,
    Fetch => Operation,
    Pull => Operation,
    Push => Operation,
    PublishPlan => PublishPlan,
    Publish => Publish,
});

routes!(LanguageRequest => LanguageResponse {
    OpenSession => SessionOpened,
    AwaitWorkspaceSeed => Empty,
    SendMessages => Messages,
    PollDiagnostics => Diagnostics,
    AwaitMessages => Messages,
    Query => QueryResult,
    ApplyWorkspaceFileChange => Messages,
    ApplyWorkspaceFileChanges => Messages,
    SetWorkspaceSnapshot => Messages,
    DisposeSession => Empty,
    ClassifyFiles => Classifications,
    ParseJsonc => JsonBuffer,
    FormatSource => Formatted,
    ParseTextureSet => Json,
    VanillaBlockModels => BlockModels,
    FeatureView => FeatureView,
    AssembleJigsaw => Jigsaw,
});

routes!(HubRequest => HubResponse {
    ListRecent => Recent,
    SaveRecent => Empty,
    RemoveRecent => Empty,
    ListLibraries => Libraries,
    SaveLibrary => Empty,
    RemoveLibrary => Empty,
    ListFavorites => Favorites,
    SetFavorite => Empty,
    ScaffoldCatalog => Catalog,
});

/// What prevents Performance from using the shared Minecraft connection.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum MinecraftHandover {
    Busy,
    /// The local world must be unlocked before another device can connect.
    UnlockLocal,
    UpdateRequired,
    Multiple,
    Rejoin {
        offer: String,
    },
    Rejoining,
}

// Debugger sessions are native TCP connections; browser hosts reject this domain.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DebuggerRequest {
    /// None releases the subscription. Each known collector is explicitly enabled or disabled.
    Diagnostics {
        session_id: Option<String>,
        collectors: Option<BTreeMap<String, bool>>,
        /// Suppress the schema when the client already has this stream revision.
        known_connection: Option<u32>,
        /// One explicit acceptance of the current handover offer.
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        rejoin: Option<String>,
        /// Without a session: Minecraft runs on another device, not this computer.
        remote: bool,
    },
    Project {
        root_path: String,
        mode: BuildMode,
        /// The build profile whose output Minecraft runs; the mode's own
        /// profile without one.
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        profile: Option<String>,
    },
    LoadSources {
        session_id: String,
        root_path: String,
        mode: BuildMode,
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        profile: Option<String>,
        target_module_uuid: String,
    },
    Configure {
        session_id: String,
        target_module_uuid: String,
        passcode: Option<String>,
        confirmed_peer_address: Option<String>,
    },
    /// Follows a game connected to Salp, which it stays when the debugger
    /// detaches. Without one, the answer is `Waiting`: ask again with its
    /// session ID, which also joins again after the game disconnected.
    Join {
        session_id: Option<String>,
        /// The script modules to debug.
        target_module_uuids: Vec<String>,
        /// Also accept games on other devices. Applies to a new session.
        remote: bool,
        /// Accept only the offer returned by the last Waiting response.
        rejoin: Option<String>,
    },
    /// Connects to a game that runs `/script debugger listen`.
    Attach {
        host: String,
        port: u16,
        target_module_uuid: Option<String>,
        passcode: Option<String>,
    },
    Command {
        session_id: String,
        command: DebuggerCommand,
        args: JsonDocument,
    },
    /// Long-polls queued events; waits up to `wait_ms` (capped) when none are queued.
    Poll {
        session_id: String,
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        wait_ms: Option<u32>,
    },
    /// Runs a slash command in the connected world (for example `reload`).
    RunCommand {
        session_id: String,
        command: String,
    },
    SetPauseOnExceptions {
        session_id: String,
        enabled: bool,
    },
    Detach {
        session_id: String,
    },
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum DebuggerCommand {
    SetBreakpoints,
    StackTrace,
    Scopes,
    Variables,
    Evaluate,
    Continue,
    Pause,
    Next,
    StepIn,
    StepOut,
    Resume,
}
impl DebuggerCommand {
    pub fn wire_name(self) -> &'static str {
        match self {
            Self::SetBreakpoints => "setBreakpoints",
            Self::StackTrace => "stackTrace",
            Self::Scopes => "scopes",
            Self::Variables => "variables",
            Self::Evaluate => "evaluate",
            Self::Continue => "continue",
            Self::Pause => "pause",
            Self::Next => "next",
            Self::StepIn => "stepIn",
            Self::StepOut => "stepOut",
            Self::Resume => "resume",
        }
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DebuggerResponse {
    Diagnostics {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        handover: Option<MinecraftHandover>,
        connection: Option<u32>,
        schema: Option<RawJson>,
        frames: Vec<RawJson>,
    },
    Project {
        modules: Vec<DebuggerModule>,
        /// Where Minecraft on another device reaches this computer.
        lan_address: Option<String>,
    },
    Sources {
        maps: u32,
        warnings: Vec<String>,
    },
    Waiting {
        session_id: String,
        link: MinecraftLinkState,
        /// The script packs of a connected game that doesn't have the wanted ones.
        loaded_packs: Option<Vec<DebuggerPlugin>>,
        /// A game has them, but its connection debugs another pack or belongs
        /// to another Salp process: it must join its world again.
        rejoin_offer: Option<String>,
    },
    Attached {
        peer_address: String,
        session_id: String,
        plugins: Vec<DebuggerPlugin>,
        configured: bool,
        /// The script module it debugs, once configured.
        target_module_uuid: Option<String>,
        /// The user must give the passcode.
        requires_passcode: bool,
        /// The peer connected from this computer, so a passcode needs no confirmation.
        loopback: bool,
    },
    Result {
        value: JsonDocument,
    },
    Events {
        events: Vec<JsonDocument>,
        connected: bool,
    },
    Empty,
}
routes!(DebuggerRequest => DebuggerResponse {
    Diagnostics => Diagnostics,
    Project => Project,
    LoadSources => Sources,
    Configure => Empty,
    Join => Attached|Waiting,
    Attach => Attached,
    Command => Result,
    Poll => Events,
    RunCommand => Empty,
    SetPauseOnExceptions => Empty,
    Detach => Empty,
});

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DebuggerPlugin {
    pub name: String,
    pub module_uuid: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DebuggerModule {
    /// The pack's name as Minecraft shows it.
    pub name: String,
    pub module_uuid: String,
    /// Every UUID the module may have in Minecraft: exports and the Dedicated
    /// Server get their own. Starts with [`Self::module_uuid`].
    pub module_uuids: Vec<String>,
    pub pack_path: String,
    pub output_path: Option<String>,
}

/// Read-only access to discovered native Minecraft content logs.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ContentLogRequest {
    Read {
        path: Option<String>,
    },
    Identify {
        project_path: String,
        folders: Vec<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ContentLogResponse {
    /// Source folder for each known project pack, null for a verified foreign
    /// pack. Unreadable or unrecognized folders are omitted.
    Packs {
        sources: BTreeMap<String, Option<String>>,
    },
    Snapshot {
        paths: Vec<String>,
        path: Option<String>,
        text: String,
        start_offset: String,
        end_offset: String,
        modified_ms: Option<f64>,
        truncated: bool,
    },
}

routes!(ContentLogRequest => ContentLogResponse {
    Identify => Packs,
    Read => Snapshot,
});

typed_routes!(Lint: LintRequest => LintResponse {
    Run(LintRunRequest) as run => Report(LintReport),
    // Check, export and report as `salp ci` does (native hosts).
    Ci(CiRequest) as ci => Ci(CiReport),
});

/// Answers of the Bedrock Dedicated Server test-runtime domain.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum BdsResponse {
    Status(BdsStatus),
    Settings(BdsSettings),
    Versions(BdsVersions),
    Worlds(BdsWorlds),
    Logs(BdsLogs),
    Empty,
}

typed_routes!(Bds: BdsRequest => BdsResponse {
    Status(BdsProjectRequest) as status => Status(BdsStatus),
    AcceptEula(BdsProjectRequest) as accept_eula => Status(BdsStatus),
    Settings(BdsProjectRequest) as settings => Settings(BdsSettings),
    UpdateSettings(BdsUpdateSettingsRequest) as update_settings => Settings(BdsSettings),
    Versions(BdsVersionsRequest) as versions => Versions(BdsVersions),
    Start(BdsStartRequest) as start => Status(BdsStatus),
    Stop(BdsProjectRequest) as stop => Status(BdsStatus),
    Restart(BdsStartRequest) as restart => Status(BdsStatus),
    Command(BdsCommandRequest) as command => Empty(),
    Logs(BdsLogsRequest) as logs => Logs(BdsLogs),
    Worlds(BdsProjectRequest) as worlds => Worlds(BdsWorlds),
    PushWorld(BdsPushWorldRequest) as push_world => Worlds(BdsWorlds),
    CreateWorld(BdsCreateWorldRequest) as create_world => Worlds(BdsWorlds),
    SelectWorld(BdsSelectWorldRequest) as select_world => Worlds(BdsWorlds),
    DeleteWorld(BdsSelectWorldRequest) as delete_world => Worlds(BdsWorlds),
});

typed_routes!(Vanilla: VanillaRequest => VanillaResponse {
    Releases as releases => Releases { releases: Vec<VanillaRelease> },
    Progress as progress => Progress { progress: Option<VanillaDownloadProgress> },
    Download(VanillaCatalogRequest) as download => Catalog(VanillaCatalog),
    InstalledCatalog(VanillaVersion) as installed_catalog => Catalog(VanillaCatalog),
    Catalog(VanillaCatalogRequest) as catalog => Catalog(VanillaCatalog),
    InstallArchive(VanillaInstallRequest) as install_archive => Catalog(VanillaCatalog),
    FeatureCatalog(VanillaFeatureCatalogRequest) as feature_catalog => FeatureCatalog { entries: Vec<FeatureCatalogEntry> },
    File(VanillaPathRequest) as file => File { bytes: Blob },
    Status(VanillaCatalogRequest) as status => Status(VanillaStatus),
});

typed_routes!(Storage: StorageRequest => StorageResponse {
    List(StorageListRequest) as list => Entries { entries: Vec<StorageEntry> },
    Remove(StorageRemoveRequest) as remove => Empty(),
});

typed_routes!(Draft: DraftRequest => DraftResponse {
    Open(DraftOpenRequest) as open => Draft(DraftSummary),
    List(ProjectRootRequest) as list => Drafts { drafts: Vec<DraftSummary> },
    Changes(DraftChangesRequest) as changes => Changes { changes: Vec<DraftFileChange> },
    Apply(DraftApplyRequest) as apply => Applied { paths: Vec<String>, check: Option<DraftCheck> },
    Check(ProjectRootRequest) as check => Checked(DraftCheck),
    Keep(DraftKeepRequest) as keep => Kept(DraftKept),
    Discard(DraftDiscardRequest) as discard => Empty(),
    Checkpoint(DraftCheckpointRequest) as checkpoint => Empty(),
    Restore(DraftCheckpointRequest) as restore => Empty(),
    Materialize(ProjectRootRequest) as materialize => Materialized { path: String, taken: Vec<String> },
});

routes!(KnowledgeRequest => KnowledgeResponse {
    SearchDocs => Docs,
    ReadDoc => Doc,
    VanillaExample => Vanilla,
    VanillaImage => VanillaImage,
    ReadVanilla => VanillaFile,
});

#[cfg(test)]
mod typed_request_tests {
    use super::*;
    use std::{
        future::Future,
        task::{Context, Poll, Waker},
    };

    fn answer<T>(call: TypedRequest<T>, response: Response) -> Result<T, HostError> {
        let future = call.dispatch(|_| std::future::ready(Ok(response)));
        let mut future = std::pin::pin!(future);
        match future
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
        {
            Poll::Ready(result) => result,
            Poll::Pending => panic!("ready service handler unexpectedly suspended"),
        }
    }

    #[test]
    fn diagnostics_handover_is_optional_and_consent_is_explicit() {
        let request = serde_json::json!({"type":"diagnostics","collectors":{},"remote":false});
        assert!(matches!(
            serde_json::from_value::<DebuggerRequest>(request).unwrap(),
            DebuggerRequest::Diagnostics { rejoin: None, .. }
        ));
        let mut response = serde_json::json!({"type":"diagnostics","frames":[]});
        assert!(matches!(
            serde_json::from_value::<DebuggerResponse>(response.clone()).unwrap(),
            DebuggerResponse::Diagnostics { handover: None, .. }
        ));
        response["handover"] = serde_json::json!({"type":"rejoin","offer":"world"});
        let decoded = serde_json::from_value::<DebuggerResponse>(response).unwrap();
        assert_eq!(
            serde_json::to_value(decoded).unwrap()["handover"]["offer"],
            "world"
        );
    }

    #[test]
    fn typed_routes_extract_named_payloads_and_unit_responses() {
        let call = FsRequest::read_text(ProjectPathRequest {
            root_path: "/project".into(),
            path: "config.json".into(),
        });
        let (contents,) = answer(
            call,
            Response::Fs(FsResponse::Text {
                contents: "{}".into(),
            }),
        )
        .unwrap();
        assert_eq!(contents, "{}");
        let call = BuildRequest::dispose_session(BuildSessionRequest {
            session_id: BuildSessionId::from("session"),
        });
        answer(call, Response::Build(BuildResponse::Empty)).unwrap();
    }

    #[test]
    fn typed_routes_reject_wrong_response_domains_and_variants() {
        let wrong_domain =
            answer(ProjectRequest::version(), Response::Fs(FsResponse::Empty)).unwrap_err();
        assert_eq!(wrong_domain.code, ErrorCode::Internal);
        let wrong_variant = answer(
            ProjectRequest::version(),
            Response::Project(ProjectResponse::ProtocolInfo(ProtocolInfo {
                protocol_version: PROTOCOL_VERSION,
                capabilities: vec![],
            })),
        )
        .unwrap_err();
        assert_eq!(wrong_variant.code, ErrorCode::Internal);
    }
}

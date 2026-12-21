"""Synap SDK - Agentic Context Management."""

from ._version import __version__
from .sdk import MaximemSynapSDK

# Re-export commonly used models
from .models.enums import CompactionLevel, ContextScope, ContextType, LogLevel
from .models.context import (
    CompactionResponse,
    CompactionStatusResponse,
    CompactionTriggerResponse,
    ContextBundle,
    ContextForPromptResponse,
    ConversationSummaryModel,
    RecentMessage,
    ContextItem,
    ContextResponse,
    Emotion,
    Episode,
    Fact,
    Preference,
    ProfileAttributeModel,
    RankedItem,
    ResponseMetadata,
    TemporalEvent,
    UnifiedContextResponse,
    UserProfileModel,
)
from .models.conversations import (
    TranscriptIngestResponse,
    TranscriptTurn,
)
from .models.config import CacheConfig, RetryPolicy, SDKConfig, TimeoutConfig
from .models.errors import (
    AgentUnavailableError,
    AuthenticationError,
    ConflictError,
    ConnectionError,
    ContextNotFoundError,
    InsufficientCreditsError,
    InvalidConversationIdError,
    InvalidInputError,
    InvalidInstanceIdError,
    ListeningAlreadyActiveError,
    ListeningNotActiveError,
    NetworkTimeoutError,
    PermanentError,
    RateLimitError,
    SDKError,
    ServiceUnavailableError,
    SessionExpiredError,
    SynapError,
    SynapPermanentError,
    SynapTransientError,
    TranscriptConflictError,
    InstanceBuildFailedError,
    InstanceNotReadyError,
    TransientError,
    AmbiguousDocument,
    AmbiguousDocumentError,
    BatchTooLargeError,
    DocumentIdInUseError,
    FeatureNotInPlanError,
    FileTooLargeError,
    FiltersNeedQueryError,
    InsufficientCreditsForDocumentError,
    MissingScopeError,
    UnsupportedFormatError,
    UrlNotFetchedError,
)
from .scoping import CustomerIdNotAcceptedError
from .webhooks import verify_webhook_signature
from .scope_ladder import ScopeAddress, ScopeLadder, ScopeLadderError, ScopeLevel
from .data import DeleteDataResult
from .memories.models import (
    BatchCreateRequest,
    BatchCreateResponse,
    CreateMemoryRequest,
    CreateMemoryResponse,
    DocumentType,
    IngestMode,
    IngestStatus,
    Memory,
    MemoryStatusResponse,
    ForgetMode,
    ForgetStatus,
    ForgetCandidate,
    ForgetResponse,
    MergeStrategy,
    UpdateMemoryRequest,
    AttachmentResult,
)
from .memories.parts import OBJECTIVES, FilePart, Objective, TextPart

__all__ = [
    # Main class
    "__version__",
    "MaximemSynapSDK",
    
    # Config
    "SDKConfig",
    "TimeoutConfig",
    "RetryPolicy",
    "CacheConfig",  # Deprecated but kept for compatibility
    
    # Response models
    "ContextResponse",
    "UnifiedContextResponse",
    "RankedItem",
    "CompactionResponse",
    "CompactionTriggerResponse",
    "CompactionStatusResponse",
    "ContextForPromptResponse",
    "RecentMessage",
    "Fact",
    "Preference",
    "Episode",
    "Emotion",
    "ResponseMetadata",
    # User profile + conversation-summary models
    "UserProfileModel",
    "ProfileAttributeModel",
    "ConversationSummaryModel",
    # Conversation ingest
    "TranscriptTurn",
    "TranscriptIngestResponse",
    
    # Backward compatibility models (deprecated)
    "ContextBundle",
    "ContextItem",
    
    # Enums
    "ContextScope",
    "ContextType",
    "CompactionLevel",
    "LogLevel",
    "DocumentType",
    "IngestMode",
    "IngestStatus",
    "MergeStrategy",
    
    # Exceptions (new hierarchy)
    "SynapError",
    "SynapTransientError",
    "SynapPermanentError",
    "NetworkTimeoutError",
    "RateLimitError",
    "ServiceUnavailableError",
    "AgentUnavailableError",
    "InsufficientCreditsError",
    "InvalidInputError",
    "InvalidInstanceIdError",
    "InvalidConversationIdError",
    "CustomerIdNotAcceptedError",
    "ScopeAddress",
    "ScopeLadder",
    "ScopeLadderError",
    "ScopeLevel",
    "AuthenticationError",
    "ContextNotFoundError",
    "ConflictError",
    "TranscriptConflictError",
    "InstanceBuildFailedError",
    "InstanceNotReadyError",
    "SessionExpiredError",
    "ListeningAlreadyActiveError",
    "ListeningNotActiveError",
    # Documents (tech spec, API and wire contract, Errors)
    "AmbiguousDocument",
    "AmbiguousDocumentError",
    "BatchTooLargeError",
    "DocumentIdInUseError",
    "FeatureNotInPlanError",
    "FileTooLargeError",
    "FiltersNeedQueryError",
    "InsufficientCreditsForDocumentError",
    "MissingScopeError",
    "UnsupportedFormatError",
    "UrlNotFetchedError",
    
    # Backward compatibility error aliases
    "SDKError",
    "TransientError",
    "PermanentError",
    "ConnectionError",
    
    # Memory models
    "Memory",
    "CreateMemoryRequest",
    "CreateMemoryResponse",
    "BatchCreateRequest",
    "BatchCreateResponse",
    "MemoryStatusResponse",
    "ForgetMode",
    "ForgetStatus",
    "ForgetCandidate",
    "ForgetResponse",
    "DeleteDataResult",
    "UpdateMemoryRequest",
    "AttachmentResult",

    # Content parts (text and files in memories.create, record_message, send_message)
    "TextPart",
    "FilePart",
    "OBJECTIVES",
    "Objective",

    # Webhooks
    "verify_webhook_signature",
]

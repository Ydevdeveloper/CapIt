using System.Text.Json.Serialization;

namespace CapItWidget;

public sealed class TokenBuckets
{
    [JsonPropertyName("uncachedInput")] public long UncachedInput { get; set; }
    [JsonPropertyName("cacheWrite")] public long CacheWrite { get; set; }
    [JsonPropertyName("cacheRead")] public long CacheRead { get; set; }
    [JsonPropertyName("output")] public long Output { get; set; }
    [JsonPropertyName("reasoning")] public long Reasoning { get; set; }
}

public sealed class TotalStats
{
    [JsonPropertyName("tokens")] public long Tokens { get; set; }
    [JsonPropertyName("rawTokens")] public long RawTokens { get; set; }
    [JsonPropertyName("elapsedMs")] public long ElapsedMs { get; set; }
    [JsonPropertyName("sessions")] public int Sessions { get; set; }
    [JsonPropertyName("buckets")] public TokenBuckets? Buckets { get; set; }
}

public sealed class CurrentStats
{
    [JsonPropertyName("id")] public string Id { get; set; } = "";
    [JsonPropertyName("title")] public string Title { get; set; } = "";
    [JsonPropertyName("categorySummary")] public string CategorySummary { get; set; } = "";
    [JsonPropertyName("categoryRatio")] public double CategoryRatio { get; set; }
    [JsonPropertyName("usedTokens")] public long UsedTokens { get; set; }
    [JsonPropertyName("maxTokens")] public long? MaxTokens { get; set; }
    [JsonPropertyName("tokenRatio")] public double TokenRatio { get; set; }
    [JsonPropertyName("elapsedMs")] public long ElapsedMs { get; set; }
    [JsonPropertyName("maxTimeMs")] public long? MaxTimeMs { get; set; }
    [JsonPropertyName("timeRatio")] public double TimeRatio { get; set; }
    [JsonPropertyName("phase")] public string Phase { get; set; } = "live";
    [JsonPropertyName("hasCap")] public bool HasCap { get; set; }
    [JsonPropertyName("capStartTimeMs")] public long? CapStartTimeMs { get; set; }
    [JsonPropertyName("rawTokens")] public long RawTokens { get; set; }
    [JsonPropertyName("buckets")] public TokenBuckets? Buckets { get; set; }
}

public sealed class HarnessState
{
    [JsonPropertyName("id")] public string Id { get; set; } = "";
    [JsonPropertyName("name")] public string Name { get; set; } = "";
    [JsonPropertyName("enforcement")] public string Enforcement { get; set; } = "Monitoring only";
    [JsonPropertyName("installed")] public bool Installed { get; set; }
    [JsonPropertyName("active")] public bool Active { get; set; }
    [JsonPropertyName("total")] public TotalStats? Total { get; set; }
    [JsonPropertyName("current")] public CurrentStats? Current { get; set; }
}

public sealed class DaemonSnapshot
{
    [JsonPropertyName("ts")] public long Ts { get; set; }
    [JsonPropertyName("tokenMode")] public string TokenMode { get; set; } = "effective";
    [JsonPropertyName("cacheReadWeight")] public double CacheReadWeight { get; set; } = 0.1;
    [JsonPropertyName("warnFraction")] public double WarnFraction { get; set; } = 0.95;
    [JsonPropertyName("preferredHarness")] public string? PreferredHarness { get; set; }
    [JsonPropertyName("preferredMode")] public string? PreferredMode { get; set; }
    [JsonPropertyName("installedIds")] public List<string> InstalledIds { get; set; } = new();
    [JsonPropertyName("activeIds")] public List<string> ActiveIds { get; set; } = new();
    [JsonPropertyName("harnesses")] public Dictionary<string, HarnessState> Harnesses { get; set; } = new();
}

public sealed class ShowEventPayload
{
    [JsonPropertyName("harness")] public string? Harness { get; set; }
    [JsonPropertyName("mode")] public string? Mode { get; set; }
}

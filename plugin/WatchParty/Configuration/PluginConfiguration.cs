using MediaBrowser.Model.Plugins;

namespace WatchParty.Plugin.Configuration;

public class PluginConfiguration : BasePluginConfiguration
{
    public const int MinJwtSecretLength = 32;

    private string _jwtSecret = string.Empty;
    private int _tokenTtlSeconds = 3600;

    public string JwtSecret
    {
        get => _jwtSecret;
        set => _jwtSecret = value ?? string.Empty;
    }

    public bool HasUsableJwtSecret => JwtSecret.Length >= MinJwtSecretLength;

    public string JwtAudience { get; set; } = "WatchParty";

    public string JwtIssuer { get; set; } = "Jellyfin";

    public int TokenTtlSeconds
    {
        get => _tokenTtlSeconds;
        set => _tokenTtlSeconds = Math.Clamp(value, 60, 86400);
    }

    public string SessionServerUrl { get; set; } = string.Empty;

    public bool HideNativeSyncButton { get; set; }

    public bool AllowDemocraticMode { get; set; }

    public static IReadOnlyList<string> ValidateSessionServerUrl(string? value)
    {
        var warnings = new List<string>();
        if (string.IsNullOrWhiteSpace(value))
        {
            return warnings;
        }

        if (!Uri.TryCreate(value.Trim(), UriKind.Absolute, out var uri))
        {
            warnings.Add("Session Server URL is not a valid absolute URL.");
            return warnings;
        }

        if (!uri.Scheme.Equals("ws", StringComparison.OrdinalIgnoreCase)
            && !uri.Scheme.Equals("wss", StringComparison.OrdinalIgnoreCase))
        {
            warnings.Add($"Session Server URL should use ws:// or wss:// (got '{uri.Scheme}://').");
        }

        if (string.IsNullOrEmpty(uri.Host))
        {
            warnings.Add("Session Server URL is missing a host.");
        }
        else if (!uri.Host.Contains('.', StringComparison.Ordinal)
            && !uri.Host.Equals("localhost", StringComparison.OrdinalIgnoreCase)
            && !System.Net.IPAddress.TryParse(uri.Host, out _))
        {
            warnings.Add($"'{uri.Host}' looks like an internal/Docker hostname that browsers cannot reach directly.");
        }

        return warnings;
    }
}

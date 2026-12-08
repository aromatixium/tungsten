using System.Collections.Concurrent;
using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging;
using Microsoft.IdentityModel.Tokens;
using WatchParty.Plugin.Configuration;

namespace WatchParty.Plugin.Controllers;

[ApiController]
[Route("WatchParty")]
public class WatchPartyController : ControllerBase
{
    private const int MaxTokensPerMinute = 30;
    private static readonly ConcurrentDictionary<string, (int Count, DateTime ResetTime)> TokenRateLimits = new();
    private static readonly ConcurrentDictionary<string, (string Content, string ETag)> ModuleCache = new(StringComparer.OrdinalIgnoreCase);

    private readonly ILogger<WatchPartyController> _logger;

    public WatchPartyController(ILogger<WatchPartyController> logger)
    {
        _logger = logger;
    }

    [HttpGet("ClientScript")]
    [Produces("text/javascript")]
    public ActionResult GetClientScript() => ServeEmbeddedJs("plugin.js");

    [HttpGet("Client/{*path}")]
    [Produces("text/javascript")]
    public ActionResult GetClientModule([FromRoute] string? path)
    {
        if (string.IsNullOrWhiteSpace(path))
        {
            return NotFound();
        }
        var normalized = path.Replace('\\', '/').TrimStart('/');
        if (normalized.Contains("..", StringComparison.Ordinal) || !normalized.EndsWith(".js", StringComparison.OrdinalIgnoreCase))
        {
            return NotFound();
        }
        return ServeEmbeddedJs(normalized);
    }

    private ActionResult ServeEmbeddedJs(string relativePath)
    {
        try
        {
            var (content, etag) = ModuleCache.GetOrAdd(relativePath, LoadResource);
            var ifNoneMatch = Request.Headers.IfNoneMatch.FirstOrDefault();
            if (!string.IsNullOrEmpty(ifNoneMatch) && ifNoneMatch == etag)
            {
                return StatusCode(304);
            }
            Response.Headers.CacheControl = "public, max-age=3600";
            Response.Headers.ETag = etag;
            return Content(content, "text/javascript");
        }
        catch (FileNotFoundException)
        {
            return NotFound();
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "[WatchParty] Failed serving client module {Path}", relativePath);
            return StatusCode(500);
        }
    }

    private static (string Content, string ETag) LoadResource(string relativePath)
    {
        var assembly = typeof(WatchPartyController).Assembly;
        var resourceName = "WatchParty.Plugin.Web." + relativePath.Replace('/', '.');
        using var stream = assembly.GetManifestResourceStream(resourceName)
            ?? throw new FileNotFoundException($"Embedded resource '{resourceName}' not found");
        using var reader = new StreamReader(stream);
        var content = reader.ReadToEnd();
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(content));
        var etag = $"\"{Convert.ToBase64String(hash)[..16]}\"";
        return (content, etag);
    }

    [HttpGet("Info")]
    [Produces("application/json")]
    public ActionResult GetInfo() => Ok(new
    {
        id = Plugin.PluginGuid,
        name = Plugin.Instance?.Name ?? "WatchParty",
        version = Plugin.PluginVersion
    });

    [HttpGet("Token")]
    [Authorize]
    [Produces("application/json")]
    public ActionResult GetToken()
    {
        var config = Plugin.Instance?.Configuration;
        if (config == null)
        {
            return StatusCode(500, new { error = "Plugin not configured" });
        }

        var userId = User.FindFirst(ClaimTypes.NameIdentifier)?.Value
            ?? User.FindFirst("Jellyfin-UserId")?.Value;
        var userName = User.FindFirst(ClaimTypes.Name)?.Value
            ?? User.Identity?.Name
            ?? "User";

        if (string.IsNullOrEmpty(userId))
        {
            return Unauthorized(new { error = "User identity not found in claims" });
        }

        var now = DateTime.UtcNow;
        var entry = TokenRateLimits.GetOrAdd(userId, _ => (0, now.AddMinutes(1)));
        if (now >= entry.ResetTime)
        {
            TokenRateLimits[userId] = (1, now.AddMinutes(1));
        }
        else if (entry.Count >= MaxTokensPerMinute)
        {
            return StatusCode(429, new { error = "Rate limit exceeded. Try again later." });
        }
        else
        {
            TokenRateLimits[userId] = (entry.Count + 1, entry.ResetTime);
        }

        if (!config.HasUsableJwtSecret)
        {
            return Ok(new
            {
                token = (string?)null,
                auth_enabled = false,
                user_id = userId,
                user_name = userName,
                session_server_url = config.SessionServerUrl,
                hide_native_sync_button = config.HideNativeSyncButton,
                allow_democratic_mode = config.AllowDemocraticMode
            });
        }

        var token = MintJwt(userId, userName, config);
        return Ok(new
        {
            token,
            auth_enabled = true,
            expires_in = config.TokenTtlSeconds,
            user_id = userId,
            user_name = userName,
            session_server_url = config.SessionServerUrl,
            hide_native_sync_button = config.HideNativeSyncButton,
            allow_democratic_mode = config.AllowDemocraticMode
        });
    }

    internal static string MintJwt(string userId, string userName, PluginConfiguration config)
    {
        if (!config.HasUsableJwtSecret)
        {
            throw new InvalidOperationException("JWT secret must be at least 32 characters.");
        }
        var key = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(config.JwtSecret));
        var creds = new SigningCredentials(key, SecurityAlgorithms.HmacSha256);
        var now = DateTime.UtcNow;
        var claims = new[]
        {
            new Claim(JwtRegisteredClaimNames.Sub, userId),
            new Claim("name", userName),
            new Claim(JwtRegisteredClaimNames.Jti, Guid.NewGuid().ToString())
        };
        var token = new JwtSecurityToken(
            issuer: config.JwtIssuer,
            audience: config.JwtAudience,
            claims: claims,
            notBefore: now,
            expires: now.AddSeconds(config.TokenTtlSeconds),
            signingCredentials: creds
        );
        return new JwtSecurityTokenHandler().WriteToken(token);
    }
}

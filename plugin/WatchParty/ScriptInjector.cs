using System.Reflection;
using System.Runtime.Loader;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Plugins;
using MediaBrowser.Model.Tasks;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Newtonsoft.Json.Linq;

namespace WatchParty.Plugin;

public class ScriptInjector : IScheduledTask
{
    private const string ClientScriptPath = "../WatchParty/ClientScript";
    private const string ScriptTag = $"<script src=\"{ClientScriptPath}\" defer></script>";
    internal const string IndexHtmlPattern = "index.html";

    private static readonly Regex ScriptTagRegex = new(
        @"[ \t]*<script\b[^>]*WatchParty/ClientScript[^>]*>\s*</script>[ \t]*\r?\n?",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static volatile bool _ftDetected;
    private static volatile bool _ftInvoked;

    private readonly ILogger<ScriptInjector> _logger;

    public string Name => "WatchParty Script Injection";
    public string Key => "WatchPartyScriptInjection";
    public string Description => "Registers WatchParty script injection with File Transformation or index.html";
    public string Category => "WatchParty";

    public ScriptInjector(ILogger<ScriptInjector> logger)
    {
        _logger = logger;
    }

    public IEnumerable<TaskTriggerInfo> GetDefaultTriggers() =>
    [
        new TaskTriggerInfo { Type = TaskTriggerInfoType.StartupTrigger }
    ];

    public async Task ExecuteAsync(IProgress<double> progress, CancellationToken cancellationToken)
    {
        progress.Report(0);
        if (!Plugin.InjectionEnabled)
        {
            progress.Report(100);
            return;
        }
        if (TryRegisterFileTransformation())
        {
            progress.Report(100);
            return;
        }
        await InjectIntoPhysicalIndexHtmlAsync(cancellationToken).ConfigureAwait(false);
        progress.Report(100);
    }

    internal static bool TransformationInvoked => _ftInvoked;

    internal static bool IsFileTransformationAvailable()
    {
        if (_ftDetected) return true;
        if (ResolveRegisterMethod() == null) return false;
        _ftDetected = true;
        return true;
    }

    private static MethodInfo? ResolveRegisterMethod()
    {
        var ftAsm = AssemblyLoadContext.All
            .SelectMany(ctx => ctx.Assemblies)
            .FirstOrDefault(a => a.FullName?.Contains("Jellyfin.Plugin.FileTransformation", StringComparison.Ordinal) ?? false);
        var iface = ftAsm?.GetType("Jellyfin.Plugin.FileTransformation.PluginInterface");
        return iface?.GetMethod("RegisterTransformation", BindingFlags.Public | BindingFlags.Static);
    }

    private bool TryRegisterFileTransformation()
    {
        try
        {
            var register = ResolveRegisterMethod();
            if (register == null) return false;
            var payload = new JObject
            {
                ["id"] = Guid.Parse(Plugin.PluginGuid),
                ["fileNamePattern"] = IndexHtmlPattern,
                ["callbackAssembly"] = typeof(ScriptInjector).Assembly.FullName,
                ["callbackClass"] = typeof(ScriptInjector).FullName,
                ["callbackMethod"] = nameof(TransformIndexHtml)
            };
            register.Invoke(null, [payload]);
            _logger.LogInformation("[WatchParty] Registered transformation with File Transformation plugin.");
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "[WatchParty] File Transformation registration failed; using fallback.");
            return false;
        }
    }

    public static string TransformIndexHtml(JObject payload)
    {
        _ftInvoked = true;
        var contents = payload["contents"]?.ToString() ?? string.Empty;
        return Plugin.InjectionEnabled ? InjectScript(contents) : contents;
    }

    internal static string InjectScript(string html)
    {
        if (html.Contains("WatchParty/ClientScript", StringComparison.OrdinalIgnoreCase))
        {
            return html;
        }
        var idx = html.LastIndexOf("</body>", StringComparison.OrdinalIgnoreCase);
        if (idx >= 0)
        {
            return html.Insert(idx, $"    {ScriptTag}\n");
        }
        idx = html.LastIndexOf("</head>", StringComparison.OrdinalIgnoreCase);
        return idx >= 0 ? html.Insert(idx, $"    {ScriptTag}\n") : $"{html}\n{ScriptTag}\n";
    }

    internal static void RemoveInjectedScriptFromIndexHtml(ILogger? logger)
    {
        var webDir = Environment.GetEnvironmentVariable("JELLYFIN_WEB_DIR") ?? "/usr/share/jellyfin/web";
        var path = Path.Combine(webDir, "index.html");
        if (!File.Exists(path)) return;
        var html = File.ReadAllText(path);
        var cleaned = ScriptTagRegex.Replace(html, string.Empty);
        if (!string.Equals(html, cleaned, StringComparison.Ordinal))
        {
            File.WriteAllText(path, cleaned);
            logger?.LogInformation("[WatchParty] Removed script tag from {Path}", path);
        }
    }

    private async Task InjectIntoPhysicalIndexHtmlAsync(CancellationToken ct)
    {
        var webDir = Environment.GetEnvironmentVariable("JELLYFIN_WEB_DIR");
        if (string.IsNullOrWhiteSpace(webDir)) return;
        var path = Path.Combine(webDir, "index.html");
        if (!File.Exists(path)) return;
        try
        {
            var html = await File.ReadAllTextAsync(path, ct).ConfigureAwait(false);
            var updated = InjectScript(html);
            if (!string.Equals(html, updated, StringComparison.Ordinal))
            {
                await File.WriteAllTextAsync(path, updated, ct).ConfigureAwait(false);
                _logger.LogInformation("[WatchParty] Injected client script into {Path}", path);
            }
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "[WatchParty] Could not write {Path}; middleware fallback will serve it.", path);
        }
    }
}

public class ScriptInjectionMiddleware
{
    private sealed class CachedHtml
    {
        public required byte[] Bytes { get; init; }
        public required string ETag { get; init; }
    }

    private static volatile CachedHtml? _cache;
    private static readonly object LoadLock = new();
    private static volatile bool _ftUnverified;

    private readonly RequestDelegate _next;

    public ScriptInjectionMiddleware(RequestDelegate next) => _next = next;

    public async Task InvokeAsync(HttpContext context, ILogger<ScriptInjectionMiddleware> logger)
    {
        var path = context.Request.Path.Value?.TrimEnd('/');
        if (!Plugin.InjectionEnabled || path is not ("/web" or "/web/index.html"))
        {
            await _next(context);
            return;
        }

        if (!_ftUnverified && ScriptInjector.IsFileTransformationAvailable())
        {
            await _next(context);
            if (!ScriptInjector.TransformationInvoked && context.Response.StatusCode == StatusCodes.Status200OK)
            {
                _ftUnverified = true;
                logger.LogWarning("[WatchParty] File Transformation did not run callback; falling back to middleware injection.");
            }
            return;
        }

        var cached = GetOrLoad(logger);
        if (cached != null)
        {
            var inm = context.Request.Headers.IfNoneMatch.FirstOrDefault();
            if (!string.IsNullOrEmpty(inm) && inm == cached.ETag)
            {
                context.Response.StatusCode = 304;
                return;
            }
            context.Response.ContentType = "text/html; charset=utf-8";
            context.Response.Headers.CacheControl = "no-cache";
            context.Response.Headers.ETag = cached.ETag;
            context.Response.ContentLength = cached.Bytes.Length;
            await context.Response.Body.WriteAsync(cached.Bytes);
            return;
        }

        await _next(context);
    }

    private static CachedHtml? GetOrLoad(ILogger logger)
    {
        if (_cache != null) return _cache;
        lock (LoadLock)
        {
            if (_cache != null) return _cache;
            try
            {
                var webDir = Environment.GetEnvironmentVariable("JELLYFIN_WEB_DIR") ?? "/usr/share/jellyfin/web";
                var html = File.ReadAllText(Path.Combine(webDir, "index.html"));
                var bytes = Encoding.UTF8.GetBytes(ScriptInjector.InjectScript(html));
                var etag = $"\"{Convert.ToBase64String(SHA256.HashData(bytes))[..16]}\"";
                _cache = new CachedHtml { Bytes = bytes, ETag = etag };
                return _cache;
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "[WatchParty] Failed reading index.html for fallback injection.");
                return null;
            }
        }
    }
}

public class ScriptInjectionStartupFilter : IStartupFilter
{
    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
    {
        app.UseMiddleware<ScriptInjectionMiddleware>();
        next(app);
    };
}

public class ServiceRegistrator : IPluginServiceRegistrator
{
    public void RegisterServices(IServiceCollection serviceCollection, IServerApplicationHost applicationHost)
    {
        serviceCollection.AddSingleton<IStartupFilter, ScriptInjectionStartupFilter>();
    }
}

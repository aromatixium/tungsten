using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;
using Microsoft.Extensions.Logging;
using WatchParty.Plugin.Configuration;

namespace WatchParty.Plugin;

public class Plugin : BasePlugin<PluginConfiguration>, IHasWebPages
{
    public const string PluginGuid = "6a9f42ed-6e36-48e3-a9f3-30bba462a178";

    public static Plugin? Instance { get; private set; }

    public static bool InjectionEnabled { get; internal set; } = true;

    private readonly ILogger<Plugin> _logger;

    public Plugin(IApplicationPaths applicationPaths, IXmlSerializer xmlSerializer, ILogger<Plugin> logger)
        : base(applicationPaths, xmlSerializer)
    {
        Instance = this;
        _logger = logger;

        if (!Configuration.HasUsableJwtSecret)
        {
            _logger.LogWarning("[WatchParty] JWT authentication disabled (JwtSecret missing or under {MinLength} chars).", PluginConfiguration.MinJwtSecretLength);
        }
        else
        {
            _logger.LogInformation("[WatchParty] JWT authentication enabled.");
        }

        foreach (var warning in PluginConfiguration.ValidateSessionServerUrl(Configuration.SessionServerUrl))
        {
            _logger.LogWarning("[WatchParty] SessionServerUrl: {Warning}", warning);
        }
    }

    public override string Name => "WatchParty";

    public override Guid Id => new(PluginGuid);

    public override string Description => "Private synchronized WatchParty rooms for Jellyfin";

    public static string PluginVersion => typeof(Plugin).Assembly.GetName().Version?.ToString(3) ?? "1.0.0";

    public override void OnUninstalling()
    {
        InjectionEnabled = false;
        try
        {
            ScriptInjector.RemoveInjectedScriptFromIndexHtml(_logger);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "[WatchParty] Failed to clean up injected script during uninstall.");
        }
        base.OnUninstalling();
    }

    public IEnumerable<PluginPageInfo> GetPages() =>
    [
        new PluginPageInfo
        {
            Name = "WatchParty",
            EmbeddedResourcePath = $"{GetType().Namespace}.Web.configPage.html"
        }
    ];
}

using WatchParty.Plugin.Configuration;
using WatchParty.Plugin.Controllers;
using Xunit;

namespace WatchParty.Plugin.Tests;

public class PluginTests
{
    [Fact]
    public void PluginGuid_IsValid()
    {
        Assert.True(Guid.TryParse(Plugin.PluginGuid, out _));
    }

    [Fact]
    public void InjectScript_InsertsWatchPartyLoaderOnce()
    {
        var html = "<html><body><div>app</div></body></html>";
        var once = ScriptInjector.InjectScript(html);
        var twice = ScriptInjector.InjectScript(once);

        Assert.Contains("../WatchParty/ClientScript", once);
        Assert.Equal(once, twice);
    }

    [Fact]
    public void MintJwt_RequiresAtLeast32Chars()
    {
        var shortCfg = new PluginConfiguration { JwtSecret = "short" };
        Assert.False(shortCfg.HasUsableJwtSecret);
        Assert.Throws<InvalidOperationException>(() => WatchPartyController.MintJwt("u1", "Alice", shortCfg));

        var validCfg = new PluginConfiguration { JwtSecret = "0123456789abcdef0123456789abcdef" };
        Assert.True(validCfg.HasUsableJwtSecret);
        var jwt = WatchPartyController.MintJwt("u1", "Alice", validCfg);
        Assert.False(string.IsNullOrWhiteSpace(jwt));
    }
}

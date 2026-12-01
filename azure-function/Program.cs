using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using VettingChat.TokenFunction;

var host = new HostBuilder()
    .ConfigureFunctionsWorkerDefaults()
    .ConfigureServices((context, services) => services.AddVettingChatTokenService(context.Configuration))
    .Build();

host.Run();

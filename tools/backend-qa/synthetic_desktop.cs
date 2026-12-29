// plan-20261216-native-qa：仅模拟 ready/info/calib 三种协议，不链接任何桌面 API。
using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Text;
class SyntheticDesktop {
    public static int Main(string[] args) {
        if (args.Length != 2 || args[0] != "serve" || !args[1].StartsWith("chatcoder_desktop_core_")) return 2;
        if (!File.Exists("fixture-only") || Environment.GetEnvironmentVariable("CHATCODER_SQLITE") != null) return 3;
        string mode = File.ReadAllText("fixture-only").Trim();
        using (var server = new NamedPipeServerStream(args[1], PipeDirection.InOut, 1)) {
            int pid = Process.GetCurrentProcess().Id;
            Console.WriteLine("{\"ready\":true,\"pid\":" + pid + ",\"pipe\":\"" + args[1] + "\"}");
            Console.Out.Flush();
            server.WaitForConnection();
            using (var r = new StreamReader(server, new UTF8Encoding(false), false, 1024, true))
            using (var w = new StreamWriter(server, new UTF8Encoding(false), 1024, true)) {
                w.AutoFlush = true;
                int count = 0;
                for (;;) {
                    string command = r.ReadLine();
                    if (command == null || command == "{\"op\":\"shutdown\"}") break;
                    if (command == "{\"op\":\"info\"}") {
                        if (mode == "broken") {
                            w.WriteLine("bad-frame");
                            break;
                        }
                        w.WriteLine("{\"ok\":true,\"data\":{\"synthetic\":true,\"counter\":" + (++count) + "}}");
                    } else if (command == "{\"op\":\"calib\"}") {
                        if (mode == "old") w.WriteLine("{\"ok\":true,\"data\":{\"error\":\"unsupported\"}}");
                        else w.WriteLine("{\"ok\":true,\"data\":{\"simulated\":true}}");
                    } else return 4;
                }
            }
        }
        return 0;
    }
}

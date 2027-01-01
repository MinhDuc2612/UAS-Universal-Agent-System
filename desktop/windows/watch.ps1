# Writes each console window that shows up to a file. UAS starts many programs, and none may flash a black window.
param([Parameter(Mandatory)][string]$Out)
Add-Type @'
using System; using System.Collections.Generic; using System.IO; using System.Runtime.InteropServices; using System.Text;
public static class Consoles {
  delegate bool Each(IntPtr window, IntPtr more);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr more);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
  public static void Watch(string file) {
    var seen = new HashSet<IntPtr>();
    for (var first = true; ; first = false) {
      EnumWindows((window, more) => {
        var name = new StringBuilder(200); var title = new StringBuilder(200);
        GetClassName(window, name, 200);
        var console = name.ToString() == "ConsoleWindowClass" || name.ToString() == "CASCADIA_HOSTING_WINDOW_CLASS";
        if (console && IsWindowVisible(window) && seen.Add(window) && !first) {
          GetWindowText(window, title, 200);
          File.AppendAllText(file, DateTime.Now.ToString("HH:mm:ss.fff") + " " + title + "\n");
        }
        return true;
      }, IntPtr.Zero);
      if (first) File.WriteAllText(file, "");
      System.Threading.Thread.Sleep(5);
    }
  }
}
'@
[Consoles]::Watch($Out)

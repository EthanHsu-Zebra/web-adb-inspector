Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = "C:\Projects\web-adb-inspector\adb-bridge"
WshShell.Run """C:\Program Files\nodejs\node.exe"" ""C:\Projects\web-adb-inspector\adb-bridge\server.mjs""", 0, False

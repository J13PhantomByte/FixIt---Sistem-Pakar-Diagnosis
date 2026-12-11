; Script Inno Setup untuk membangun FixIt-Diagnostic-Agent-Setup.exe
; Dijalankan di Windows (lokal atau GitHub Actions windows-latest) setelah PyInstaller selesai.

#define MyAppName "FixIt Diagnostic Agent"
#define MyAppVersion "2.0.0"
#define MyAppPublisher "FixIt Project"
#define MyAppURL "https://github.com/J13PhantomByte/FixIt---Sistem-Pakar-Diagnosis"
#define MyAppExeName "FixIt-Diagnostic-Agent.exe"

[Setup]
AppId={{8F64B3A2-4C19-4F0C-937D-9B7A2C1D4E10}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}
DefaultDirName={localappdata}\Programs\FixItDiagnosticAgent
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir=..\dist
OutputBaseFilename=FixIt-Diagnostic-Agent-Setup
Compression=lzma
SolidCompression=yes
WizardStyle=modern

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked
Name: "autostart"; Description: "Jalankan FixIt Diagnostic Agent otomatis saat Windows dimulai"; GroupDescription: "Opsi Tambahan:"; Flags: unchecked

[Files]
Source: "..\dist\{#MyAppExeName}"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{group}\Uninstall {#MyAppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "FixItDiagnosticAgent"; ValueData: """{app}\{#MyAppExeName}"""; Flags: uninsdeletevalue; Tasks: autostart
Root: HKCU; Subkey: "Software\Classes\fixit"; ValueType: string; ValueName: ""; ValueData: "URL:FixIt Protocol"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\fixit"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "Software\Classes\fixit\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: """{app}\{#MyAppExeName}"",0"
Root: HKCU; Subkey: "Software\Classes\fixit\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\{#MyAppExeName}"" --claim-uri ""%1"""

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
Type: filesandordirs; Name: "{localappdata}\FixItDiagnosticAgent"

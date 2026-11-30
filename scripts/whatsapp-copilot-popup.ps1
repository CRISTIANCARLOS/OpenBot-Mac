param(
    [Parameter(Mandatory = $true)]
    [string]$PayloadPath,
    [Parameter(Mandatory = $true)]
    [string]$ResultPath,
    [int]$TimeoutSeconds = 30
)

$ErrorActionPreference = "Stop"

Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase

# Benign standard Windows idle/cursor APIs (GetLastInputInfo + GetCursorPos + GetForegroundWindow)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class UserActivityMonitor {
    [StructLayout(LayoutKind.Sequential)]
    private struct LASTINPUTINFO {
        public uint cbSize;
        public uint dwTime;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT {
        public int X;
        public int Y;
    }

    [DllImport("user32.dll")]
    private static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);

    [DllImport("user32.dll")]
    private static extern bool GetCursorPos(out POINT lpPoint);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);

    public static uint GetLastInputTick() {
        LASTINPUTINFO lii = new LASTINPUTINFO();
        lii.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
        if (GetLastInputInfo(ref lii)) return lii.dwTime;
        return 0;
    }

    public static string GetCursorSignature() {
        POINT p;
        if (GetCursorPos(out p)) return p.X + "," + p.Y;
        return "";
    }

    public static string GetForegroundTitle() {
        IntPtr hwnd = GetForegroundWindow();
        if (hwnd == IntPtr.Zero) return "";
        StringBuilder sb = new StringBuilder(256);
        GetWindowText(hwnd, sb, sb.Capacity);
        return sb.ToString();
    }
}
"@

$rawJson = [System.IO.File]::ReadAllText($PayloadPath, [System.Text.Encoding]::UTF8)
$payload = $rawJson | ConvertFrom-Json

$contact = [string]($payload.contact)
if ([string]::IsNullOrWhiteSpace($contact)) { $contact = "Contato WhatsApp" }
$incoming = [string]($payload.incoming)
$summary = [string]($payload.summary)
$optFormal = [string]($payload.formal)
$optObjetiva = [string]($payload.objetiva)
$optCordial = [string]($payload.cordial)

# Read Glassmorphism toggle from OpenBot Appearance Settings (openbot-appearance-preference-v1.json)
$useGlass = $true
$appearancePrefPath = Join-Path $env:APPDATA "OpenBot\openbot-appearance-preference-v1.json"
if (Test-Path $appearancePrefPath) {
    try {
        $appPref = Get-Content $appearancePrefPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($null -ne $appPref.transparentWindow) {
            $useGlass = [bool]$appPref.transparentWindow
        }
    } catch {}
}

$shellTopColor = if ($useGlass) { "#D61C1C20" } else { "#FF1A1A1A" }
$shellBotColor = if ($useGlass) { "#CC121215" } else { "#FF1A1A1A" }
$shellBorderTop = if ($useGlass) { "#38FFFFFF" } else { "#FF2E2E31" }
$shellBorderBot = if ($useGlass) { "#14FFFFFF" } else { "#FF2E2E31" }
$optBgColor = if ($useGlass) { "#7A222226" } else { "#FF212121" }
$optBorderColor = if ($useGlass) { "#22FFFFFF" } else { "#FF2D2D30" }
$ctxBgColor = if ($useGlass) { "#780D0D10" } else { "#FF141414" }
$ctxBorderColor = if ($useGlass) { "#1CFFFFFF" } else { "#FF262629" }

[xml]$xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="OpenBot - Copiloto WhatsApp"
        Width="424"
        SizeToContent="Height"
        WindowStyle="None"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="True"
        ShowInTaskbar="False"
        ShowActivated="False"
        ResizeMode="NoResize"
        FontFamily="Segoe UI Variable Text, Segoe UI, Inter, sans-serif"
        TextOptions.TextFormattingMode="Ideal"
        TextOptions.TextRenderingMode="ClearType"
        UseLayoutRounding="True">
    <Window.Resources>
        <Style x:Key="OpenBotOptionButton" TargetType="Button">
            <Setter Property="Background" Value="$optBgColor"/>
            <Setter Property="BorderBrush" Value="$optBorderColor"/>
            <Setter Property="BorderThickness" Value="1"/>
            <Setter Property="Padding" Value="12,9"/>
            <Setter Property="HorizontalContentAlignment" Value="Stretch"/>
            <Setter Property="Cursor" Value="Hand"/>
            <Setter Property="Template">
                <Setter.Value>
                    <ControlTemplate TargetType="Button">
                        <Border x:Name="card"
                                Background="{TemplateBinding Background}"
                                BorderBrush="{TemplateBinding BorderBrush}"
                                BorderThickness="{TemplateBinding BorderThickness}"
                                CornerRadius="12"
                                Padding="{TemplateBinding Padding}">
                            <ContentPresenter/>
                        </Border>
                        <ControlTemplate.Triggers>
                            <Trigger Property="IsMouseOver" Value="True">
                                <Setter TargetName="card" Property="Background" Value="#9E2A2A30"/>
                                <Setter TargetName="card" Property="BorderBrush" Value="#42FFFFFF"/>
                            </Trigger>
                            <Trigger Property="IsPressed" Value="True">
                                <Setter TargetName="card" Property="Background" Value="#B8303038"/>
                                <Setter TargetName="card" Property="BorderBrush" Value="#6BC7D9"/>
                            </Trigger>
                        </ControlTemplate.Triggers>
                    </ControlTemplate>
                </Setter.Value>
            </Setter>
        </Style>

        <Style x:Key="OpenBotPrimaryPill" TargetType="Button">
            <Setter Property="Background" Value="#F0F0F0"/>
            <Setter Property="Foreground" Value="#141414"/>
            <Setter Property="FontSize" Value="12"/>
            <Setter Property="FontWeight" Value="SemiBold"/>
            <Setter Property="Padding" Value="14,7"/>
            <Setter Property="Cursor" Value="Hand"/>
            <Setter Property="Template">
                <Setter.Value>
                    <ControlTemplate TargetType="Button">
                        <Border x:Name="pill" Background="{TemplateBinding Background}" CornerRadius="999" Padding="{TemplateBinding Padding}">
                            <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
                        </Border>
                        <ControlTemplate.Triggers>
                            <Trigger Property="IsMouseOver" Value="True">
                                <Setter TargetName="pill" Property="Background" Value="#FFFFFF"/>
                            </Trigger>
                            <Trigger Property="IsPressed" Value="True">
                                <Setter TargetName="pill" Property="Background" Value="#DCDCDC"/>
                            </Trigger>
                        </ControlTemplate.Triggers>
                    </ControlTemplate>
                </Setter.Value>
            </Setter>
        </Style>

        <Style x:Key="OpenBotGhostPill" TargetType="Button">
            <Setter Property="Background" Value="#212121"/>
            <Setter Property="Foreground" Value="#979797"/>
            <Setter Property="BorderBrush" Value="#2E2E31"/>
            <Setter Property="BorderThickness" Value="1"/>
            <Setter Property="FontSize" Value="12"/>
            <Setter Property="FontWeight" Value="Medium"/>
            <Setter Property="Padding" Value="12,7"/>
            <Setter Property="Cursor" Value="Hand"/>
            <Setter Property="Template">
                <Setter.Value>
                    <ControlTemplate TargetType="Button">
                        <Border x:Name="pill" Background="{TemplateBinding Background}"
                                BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="{TemplateBinding BorderThickness}"
                                CornerRadius="999" Padding="{TemplateBinding Padding}">
                            <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
                        </Border>
                        <ControlTemplate.Triggers>
                            <Trigger Property="IsMouseOver" Value="True">
                                <Setter TargetName="pill" Property="Background" Value="#2A2A2D"/>
                                <Setter Property="Foreground" Value="#FFFFFF"/>
                            </Trigger>
                        </ControlTemplate.Triggers>
                    </ControlTemplate>
                </Setter.Value>
            </Setter>
        </Style>

        <Style x:Key="OpenBotCloseIcon" TargetType="Button">
            <Setter Property="Background" Value="Transparent"/>
            <Setter Property="Foreground" Value="#6A6A6A"/>
            <Setter Property="Width" Value="24"/>
            <Setter Property="Height" Value="24"/>
            <Setter Property="Cursor" Value="Hand"/>
            <Setter Property="Template">
                <Setter.Value>
                    <ControlTemplate TargetType="Button">
                        <Border x:Name="bd" Background="{TemplateBinding Background}" CornerRadius="999">
                            <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
                        </Border>
                        <ControlTemplate.Triggers>
                            <Trigger Property="IsMouseOver" Value="True">
                                <Setter TargetName="bd" Property="Background" Value="#2A2A2D"/>
                                <Setter Property="Foreground" Value="#FFFFFF"/>
                            </Trigger>
                        </ControlTemplate.Triggers>
                    </ControlTemplate>
                </Setter.Value>
            </Setter>
        </Style>
    </Window.Resources>

    <Border Margin="14" CornerRadius="16" BorderThickness="1">
        <Border.Background>
            <LinearGradientBrush StartPoint="0,0" EndPoint="0,1">
                <GradientStop Color="$shellTopColor" Offset="0.0"/>
                <GradientStop Color="$shellBotColor" Offset="1.0"/>
            </LinearGradientBrush>
        </Border.Background>
        <Border.BorderBrush>
            <LinearGradientBrush StartPoint="0,0" EndPoint="0,1">
                <GradientStop Color="$shellBorderTop" Offset="0.0"/>
                <GradientStop Color="$shellBorderBot" Offset="1.0"/>
            </LinearGradientBrush>
        </Border.BorderBrush>
        <Border.Effect>
            <DropShadowEffect BlurRadius="28" ShadowDepth="8" Opacity="0.65" Color="#000000"/>
        </Border.Effect>

        <Grid>
            <Grid.RowDefinitions>
                <RowDefinition Height="Auto"/>
                <RowDefinition Height="Auto"/>
                <RowDefinition Height="3"/>
            </Grid.RowDefinitions>

            <Grid x:Name="HeaderDragArea" Grid.Row="0" Margin="14,13,12,10" Background="Transparent">
                <Grid.ColumnDefinitions>
                    <ColumnDefinition Width="Auto"/>
                    <ColumnDefinition Width="*"/>
                    <ColumnDefinition Width="Auto"/>
                    <ColumnDefinition Width="Auto"/>
                </Grid.ColumnDefinitions>

                <Border Grid.Column="0" Width="30" Height="30" CornerRadius="15" Background="#D6ADF2" Margin="0,0,10,0" VerticalAlignment="Center">
                    <StackPanel Orientation="Horizontal" HorizontalAlignment="Center" VerticalAlignment="Center">
                        <Ellipse Width="4" Height="6" Fill="#040007" Margin="0,0,4,0"/>
                        <Ellipse Width="4" Height="6" Fill="#040007"/>
                    </StackPanel>
                </Border>

                <StackPanel Grid.Column="1" VerticalAlignment="Center">
                    <TextBlock x:Name="TxtContact" Foreground="#FFFFFF" FontSize="13.5" FontWeight="SemiBold" TextTrimming="CharacterEllipsis"/>
                    <StackPanel Orientation="Horizontal" Margin="0,2,0,0" VerticalAlignment="Center">
                        <Ellipse Width="6" Height="6" Fill="#D97757" Margin="0,0,5,0" VerticalAlignment="Center"/>
                        <TextBlock Text="Copiloto WhatsApp · Sonnet 4.6" Foreground="#979797" FontSize="11"/>
                    </StackPanel>
                </StackPanel>

                <Border Grid.Column="2" x:Name="BadgeTimer" Background="#242426" BorderBrush="#333336" BorderThickness="1"
                        CornerRadius="999" Padding="9,3" VerticalAlignment="Center" Margin="8,0,6,0">
                    <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
                        <Ellipse x:Name="DotTimer" Width="6" Height="6" Fill="#31CF76" Margin="0,0,5,0" VerticalAlignment="Center"/>
                        <TextBlock x:Name="TxtTimer" Text="30s" Foreground="#DCDCDC" FontSize="11" FontWeight="SemiBold"/>
                    </StackPanel>
                </Border>

                <Button x:Name="BtnCloseX" Grid.Column="3" Style="{StaticResource OpenBotCloseIcon}" VerticalAlignment="Center" ToolTip="Ignorar (Esc)">
                    <TextBlock Text="X" FontSize="10" FontWeight="Bold"/>
                </Button>
            </Grid>

            <StackPanel Grid.Row="1" Margin="14,0,14,13">
                <Border Background="$ctxBgColor" BorderBrush="$ctxBorderColor" BorderThickness="1" CornerRadius="10" Padding="11,8" Margin="0,0,0,10">
                    <StackPanel>
                        <TextBlock x:Name="TxtSummary" Foreground="#DCDCDC" FontSize="12" FontWeight="Medium" TextWrapping="Wrap" LineHeight="17"/>
                        <TextBlock x:Name="TxtIncoming" Foreground="#88888E" FontSize="11.5" TextWrapping="Wrap" Margin="0,4,0,0" LineHeight="16"/>
                    </StackPanel>
                </Border>

                <Button x:Name="BtnFormal" Style="{StaticResource OpenBotOptionButton}" Margin="0,0,0,6">
                    <StackPanel>
                        <StackPanel Orientation="Horizontal" Margin="0,0,0,4" VerticalAlignment="Center">
                            <Border Background="#2A2A2D" CornerRadius="4" Padding="5,1" Margin="0,0,6,0">
                                <TextBlock Text="1" Foreground="#979797" FontSize="10" FontWeight="SemiBold"/>
                            </Border>
                            <TextBlock Text="Formal" Foreground="#8BDEE8" FontSize="11" FontWeight="SemiBold" VerticalAlignment="Center"/>
                        </StackPanel>
                        <TextBlock x:Name="TxtFormal" Foreground="#F0F0F0" FontSize="12.5" TextWrapping="Wrap" LineHeight="18"/>
                    </StackPanel>
                </Button>

                <Button x:Name="BtnObjetiva" Style="{StaticResource OpenBotOptionButton}" Margin="0,0,0,6">
                    <StackPanel>
                        <StackPanel Orientation="Horizontal" Margin="0,0,0,4" VerticalAlignment="Center">
                            <Border Background="#2A2A2D" CornerRadius="4" Padding="5,1" Margin="0,0,6,0">
                                <TextBlock Text="2" Foreground="#979797" FontSize="10" FontWeight="SemiBold"/>
                            </Border>
                            <TextBlock Text="Objetiva" Foreground="#DCDCDC" FontSize="11" FontWeight="SemiBold" VerticalAlignment="Center"/>
                        </StackPanel>
                        <TextBlock x:Name="TxtObjetiva" Foreground="#F0F0F0" FontSize="12.5" TextWrapping="Wrap" LineHeight="18"/>
                    </StackPanel>
                </Button>

                <Button x:Name="BtnCordial" Style="{StaticResource OpenBotOptionButton}" Margin="0,0,0,10">
                    <StackPanel>
                        <StackPanel Orientation="Horizontal" Margin="0,0,0,4" VerticalAlignment="Center">
                            <Border Background="#2A2A2D" CornerRadius="4" Padding="5,1" Margin="0,0,6,0">
                                <TextBlock Text="3" Foreground="#979797" FontSize="10" FontWeight="SemiBold"/>
                            </Border>
                            <TextBlock Text="Cordial" Foreground="#979797" FontSize="11" FontWeight="SemiBold" VerticalAlignment="Center"/>
                        </StackPanel>
                        <TextBlock x:Name="TxtCordial" Foreground="#F0F0F0" FontSize="12.5" TextWrapping="Wrap" LineHeight="18"/>
                    </StackPanel>
                </Button>

                <Grid>
                    <Grid.ColumnDefinitions>
                        <ColumnDefinition Width="*"/>
                        <ColumnDefinition Width="Auto"/>
                        <ColumnDefinition Width="Auto"/>
                    </Grid.ColumnDefinitions>

                    <Border Grid.Column="0" x:Name="InputShell" Background="#141414" BorderBrush="#2C2C30" BorderThickness="1" CornerRadius="10" Padding="10,0">
                        <Grid>
                            <TextBlock x:Name="TxtPlaceholder" Text="Digitar resposta..." Foreground="#6A6A6A" FontSize="12"
                                       VerticalAlignment="Center" IsHitTestVisible="False"/>
                            <TextBox x:Name="TxtCustom" Background="Transparent" Foreground="#FFFFFF" BorderThickness="0"
                                     FontSize="12" CaretBrush="#F0F0F0" VerticalContentAlignment="Center" Padding="0,7"/>
                        </Grid>
                    </Border>

                    <Button x:Name="BtnSendCustom" Grid.Column="1" Content="Enviar" Style="{StaticResource OpenBotPrimaryPill}" Margin="7,0,0,0"/>
                    <Button x:Name="BtnIgnore" Grid.Column="2" Content="Ignorar" Style="{StaticResource OpenBotGhostPill}" Margin="5,0,0,0"/>
                </Grid>

                <TextBlock x:Name="TxtStatus" Text="Ignora automaticamente em 30s · pausa se voce digitar"
                           Foreground="#6A6A6A" FontSize="10.5" Margin="2,8,0,0" TextTrimming="CharacterEllipsis"/>
            </StackPanel>

            <Border Grid.Row="2" CornerRadius="0,0,15,15" ClipToBounds="True" Background="Transparent">
                <ProgressBar x:Name="ProgressTimer" Height="3" Minimum="0" Maximum="100" Value="100"
                             Foreground="#007CF7" Background="Transparent" BorderThickness="0"/>
            </Border>
        </Grid>
    </Border>
</Window>
"@

$reader = New-Object System.Xml.XmlNodeReader $xaml
$window = [Windows.Markup.XamlReader]::Load($reader)

$headerDrag = $window.FindName("HeaderDragArea")
$txtContact = $window.FindName("TxtContact")
$txtSummary = $window.FindName("TxtSummary")
$txtIncoming = $window.FindName("TxtIncoming")
$txtStatus = $window.FindName("TxtStatus")
$txtTimer = $window.FindName("TxtTimer")
$dotTimer = $window.FindName("DotTimer")
$badgeTimer = $window.FindName("BadgeTimer")
$progressTimer = $window.FindName("ProgressTimer")
$btnCloseX = $window.FindName("BtnCloseX")
$btnFormal = $window.FindName("BtnFormal")
$btnObjetiva = $window.FindName("BtnObjetiva")
$btnCordial = $window.FindName("BtnCordial")
$txtFormal = $window.FindName("TxtFormal")
$txtObjetiva = $window.FindName("TxtObjetiva")
$txtCordial = $window.FindName("TxtCordial")
$inputShell = $window.FindName("InputShell")
$txtPlaceholder = $window.FindName("TxtPlaceholder")
$txtCustom = $window.FindName("TxtCustom")
$btnSendCustom = $window.FindName("BtnSendCustom")
$btnIgnore = $window.FindName("BtnIgnore")

$txtContact.Text = $contact
$txtSummary.Text = if ($summary) { $summary } else { "Nova mensagem recebida" }
$txtIncoming.Text = if ($incoming) { "`"$incoming`"" } else { "" }
if (-not $incoming) { $txtIncoming.Visibility = "Collapsed" }

$txtFormal.Text = $optFormal
$txtObjetiva.Text = $optObjetiva
$txtCordial.Text = $optCordial
if (-not $optFormal) { $btnFormal.Visibility = "Collapsed" }
if (-not $optObjetiva) { $btnObjetiva.Visibility = "Collapsed" }
if (-not $optCordial) { $btnCordial.Visibility = "Collapsed" }

$headerDrag.Add_MouseLeftButtonDown({
    try { $window.DragMove() } catch {}
})

$brushConv = [System.Windows.Media.BrushConverter]::new()
$brAccent = $brushConv.ConvertFromString("#007CF7")
$brWarn = $brushConv.ConvertFromString("#FF9412")
$brWarnSoft = $brushConv.ConvertFromString("#2B2114")
$brWarnBorder = $brushConv.ConvertFromString("#543A18")
$brSuccess = $brushConv.ConvertFromString("#31CF76")
$brBadgeBg = $brushConv.ConvertFromString("#242426")
$brBadgeBorder = $brushConv.ConvertFromString("#333336")
$brTextSec = $brushConv.ConvertFromString("#DCDCDC")
$brTextDim = $brushConv.ConvertFromString("#6A6A6A")
$brInputBorder = $brushConv.ConvertFromString("#2C2C30")
$brInputFocus = $brushConv.ConvertFromString("#6A6A6A")

# Shared mutable state hashtable (100% safe across all WPF event handler scopes)
$state = @{
    totalMs           = [double]($TimeoutSeconds * 1000)
    remainingMs       = [double]($TimeoutSeconds * 1000)
    lastInputTick     = [UserActivityMonitor]::GetLastInputTick()
    lastCursorSig     = [UserActivityMonitor]::GetCursorSignature()
    lastTypingAt      = [DateTime]::MinValue
    typingEventsCount = 0
    typingPausedOnce  = $false
    localTypingActive = $false
    closed            = $false
    result            = @{
        action            = "ignored_timeout"
        choice            = $null
        text              = $null
        contact           = $contact
        typingPausedOnce  = $false
        typingEventsCount = 0
        reason            = "Ignorado automaticamente apos ${TimeoutSeconds}s"
    }
}

$tickMs = 150
$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds($tickMs)

function Close-PopupWithResult {
    param([string]$Action, $Choice, $Text, [string]$Reason)
    if ($state.closed) { return }
    $state.closed = $true
    $state.result = @{
        action            = $Action
        choice            = $Choice
        text              = $Text
        contact           = $contact
        typingPausedOnce  = $state.typingPausedOnce
        typingEventsCount = $state.typingEventsCount
        reason            = $Reason
    }
    try { $timer.Stop() } catch {}
    try { $window.Close() } catch {}
}

$btnFormal.Add_Click({ Close-PopupWithResult -Action "selected" -Choice "formal" -Text $optFormal -Reason "Opcao 1 (Formal) escolhida" })
$btnObjetiva.Add_Click({ Close-PopupWithResult -Action "selected" -Choice "objetiva" -Text $optObjetiva -Reason "Opcao 2 (Objetiva) escolhida" })
$btnCordial.Add_Click({ Close-PopupWithResult -Action "selected" -Choice "cordial" -Text $optCordial -Reason "Opcao 3 (Cordial) escolhida" })
$btnIgnore.Add_Click({ Close-PopupWithResult -Action "ignored_manual" -Choice $null -Text $null -Reason "Ignorado manualmente" })
$btnCloseX.Add_Click({ Close-PopupWithResult -Action "ignored_manual" -Choice $null -Text $null -Reason "Fechado manualmente" })

$btnSendCustom.Add_Click({
    $customText = $txtCustom.Text.Trim()
    if ($customText.Length -gt 0) {
        Close-PopupWithResult -Action "selected" -Choice "custom" -Text $customText -Reason "Resposta personalizada enviada"
    }
})

$txtCustom.Add_GotKeyboardFocus({
    $state.localTypingActive = $true
    $state.lastTypingAt = [DateTime]::UtcNow
    $inputShell.BorderBrush = $brInputFocus
})
$txtCustom.Add_LostKeyboardFocus({
    $state.localTypingActive = ($txtCustom.Text.Trim().Length -gt 0)
    $inputShell.BorderBrush = $brInputBorder
})
$txtCustom.Add_TextChanged({
    $hasText = ($txtCustom.Text.Length -gt 0)
    $txtPlaceholder.Visibility = if ($hasText) { "Collapsed" } else { "Visible" }
    $state.localTypingActive = ($txtCustom.Text.Trim().Length -gt 0) -or $txtCustom.IsKeyboardFocused
    $state.lastTypingAt = [DateTime]::UtcNow
    $state.typingEventsCount++
})
$txtCustom.Add_KeyDown({
    param($s, $e)
    $state.lastTypingAt = [DateTime]::UtcNow
    $state.typingEventsCount++
    if ($e.Key -eq [System.Windows.Input.Key]::Enter) {
        $customText = $txtCustom.Text.Trim()
        if ($customText.Length -gt 0) {
            Close-PopupWithResult -Action "selected" -Choice "custom" -Text $customText -Reason "Resposta personalizada enviada (Enter)"
        }
    } elseif ($e.Key -eq [System.Windows.Input.Key]::Escape) {
        Close-PopupWithResult -Action "ignored_manual" -Choice $null -Text $null -Reason "Ignorado via Esc"
    }
})

$window.Add_KeyDown({
    param($s, $e)
    if ($e.Key -eq [System.Windows.Input.Key]::Escape) {
        Close-PopupWithResult -Action "ignored_manual" -Choice $null -Text $null -Reason "Ignorado via Esc"
    } elseif (-not $txtCustom.IsKeyboardFocused) {
        if ($e.Key -eq [System.Windows.Input.Key]::D1 -and $optFormal) {
            Close-PopupWithResult -Action "selected" -Choice "formal" -Text $optFormal -Reason "Atalho 1 (Formal)"
        } elseif ($e.Key -eq [System.Windows.Input.Key]::D2 -and $optObjetiva) {
            Close-PopupWithResult -Action "selected" -Choice "objetiva" -Text $optObjetiva -Reason "Atalho 2 (Objetiva)"
        } elseif ($e.Key -eq [System.Windows.Input.Key]::D3 -and $optCordial) {
            Close-PopupWithResult -Action "selected" -Choice "cordial" -Text $optCordial -Reason "Atalho 3 (Cordial)"
        }
    }
})

$window.Add_ContentRendered({
    $workArea = [System.Windows.SystemParameters]::WorkArea
    $window.Left = $workArea.Right - $window.ActualWidth - 4
    $window.Top = $workArea.Bottom - $window.ActualHeight - 4
    # Baseline input tick right when window becomes visible
    $state.lastInputTick = [UserActivityMonitor]::GetLastInputTick()
    $state.lastCursorSig = [UserActivityMonitor]::GetCursorSignature()
})

$window.Add_Closed({
    try { $timer.Stop() } catch {}
})

$timer.Add_Tick({
    if ($state.closed) { return }

    $now = [DateTime]::UtcNow
    $currTick = [UserActivityMonitor]::GetLastInputTick()
    $currCursor = [UserActivityMonitor]::GetCursorSignature()

    # If Windows last-input timestamp advanced while cursor stayed stationary -> keyboard typing!
    if ($currTick -ne $state.lastInputTick) {
        $mouseMoved = ($currCursor -ne $state.lastCursorSig)
        $state.lastInputTick = $currTick
        $state.lastCursorSig = $currCursor
        if (-not $mouseMoved) {
            $state.lastTypingAt = $now
            $state.typingEventsCount++
        }
    } else {
        $state.lastCursorSig = $currCursor
    }

    $secsSinceKey = if ($state.lastTypingAt -eq [DateTime]::MinValue) { 999.0 } else { ($now - $state.lastTypingAt).TotalSeconds }
    $isTypingPopup = $state.localTypingActive -or $txtCustom.IsKeyboardFocused -or ($txtCustom.Text.Trim().Length -gt 0)
    $isTypingGlobal = ($secsSinceKey -lt 3.5)
    $isInWhatsApp = ([UserActivityMonitor]::GetForegroundTitle()) -match "WhatsApp"

    if ($isTypingPopup -or $isTypingGlobal) {
        $state.typingPausedOnce = $true
        $badgeTimer.Background = $brWarnSoft
        $badgeTimer.BorderBrush = $brWarnBorder
        $dotTimer.Fill = $brWarn
        $txtTimer.Foreground = $brWarn
        $txtTimer.Text = if ($isTypingPopup) { "Digitando" } else { "Aguardando" }
        $progressTimer.Foreground = $brWarn
        $txtStatus.Foreground = $brWarn
        $txtStatus.Text = if ($isTypingPopup) {
            "Digitando resposta personalizada · timer pausado"
        } elseif ($isInWhatsApp) {
            "Digitacao detectada no WhatsApp · aguardando voce"
        } else {
            "Digitacao detectada · timer pausado aguardando voce"
        }
        return
    }

    $state.remainingMs -= $tickMs
    $secsLeft = [Math]::Max(0, [Math]::Ceiling($state.remainingMs / 1000.0))
    $badgeTimer.Background = $brBadgeBg
    $badgeTimer.BorderBrush = $brBadgeBorder
    $dotTimer.Fill = $brSuccess
    $txtTimer.Foreground = $brTextSec
    $txtTimer.Text = "${secsLeft}s"
    $progressTimer.Foreground = $brAccent
    $progressTimer.Value = [Math]::Max(0, ($state.remainingMs / $state.totalMs) * 100.0)
    $txtStatus.Foreground = $brTextDim
    $txtStatus.Text = "Ignora automaticamente em ${secsLeft}s · pausa se voce digitar"

    if ($state.remainingMs -le 0) {
        Close-PopupWithResult -Action "ignored_timeout" -Choice $null -Text $null -Reason "Ignorado automaticamente apos ${TimeoutSeconds}s sem escolha"
    }
})

$timer.Start()
try {
    [void]$window.ShowDialog()
} finally {
    try { $timer.Stop() } catch {}
}

$jsonOut = $state.result | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText($ResultPath, $jsonOut, [System.Text.Encoding]::UTF8)

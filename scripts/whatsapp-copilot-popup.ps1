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
Add-Type -AssemblyName System.Windows.Forms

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

$shellTopColor = if ($useGlass) { "#E0A59493" } else { "#FF937D73" }
$shellMidColor = if ($useGlass) { "#DE7A685C" } else { "#FF7A685C" }
$shellBotColor = if ($useGlass) { "#EB504239" } else { "#FF504239" }
$shellBorderTop = if ($useGlass) { "#A8D1B6AC" } else { "#FFD1B6AC" }
$shellBorderBot = if ($useGlass) { "#4CA59493" } else { "#FF7A685C" }
$optBgColor = if ($useGlass) { "#E6232323" } else { "#FF232323" }
$optBorderColor = if ($useGlass) { "#33D1B6AC" } else { "#FF393939" }
$ctxBgColor = if ($useGlass) { "#8F3A2F29" } else { "#FF3A2F29" }
$ctxBorderColor = if ($useGlass) { "#42F8DAE4" } else { "#FF7A685C" }

[xml]$xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="OpenBot - Copiloto WhatsApp"
        Width="440"
        SizeToContent="Height"
        WindowStyle="None"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="True"
        ShowInTaskbar="False"
        ShowActivated="False"
        ResizeMode="NoResize"
        FontFamily="Segoe UI Variable Display, Segoe UI Variable Text, Segoe UI, Inter, sans-serif"
        TextOptions.TextFormattingMode="Ideal"
        TextOptions.TextRenderingMode="ClearType"
        UseLayoutRounding="True">
    <Window.Resources>
        <Style x:Key="OpenBotOptionButton" TargetType="Button">
            <Setter Property="Background" Value="$optBgColor"/>
            <Setter Property="BorderBrush" Value="$optBorderColor"/>
            <Setter Property="BorderThickness" Value="1"/>
            <Setter Property="Padding" Value="13,10"/>
            <Setter Property="HorizontalContentAlignment" Value="Stretch"/>
            <Setter Property="Cursor" Value="Hand"/>
            <Setter Property="Template">
                <Setter.Value>
                    <ControlTemplate TargetType="Button">
                        <Border x:Name="card"
                                Background="{TemplateBinding Background}"
                                BorderBrush="{TemplateBinding BorderBrush}"
                                BorderThickness="{TemplateBinding BorderThickness}"
                                CornerRadius="18"
                                Padding="{TemplateBinding Padding}">
                            <ContentPresenter/>
                        </Border>
                        <ControlTemplate.Triggers>
                            <Trigger Property="IsMouseOver" Value="True">
                                <Setter TargetName="card" Property="Background" Value="#F22D2928"/>
                                <Setter TargetName="card" Property="BorderBrush" Value="#80F8DAE4"/>
                            </Trigger>
                            <Trigger Property="IsPressed" Value="True">
                                <Setter TargetName="card" Property="Background" Value="#FA36302E"/>
                                <Setter TargetName="card" Property="BorderBrush" Value="#FFF8DAE4"/>
                            </Trigger>
                        </ControlTemplate.Triggers>
                    </ControlTemplate>
                </Setter.Value>
            </Setter>
        </Style>

        <Style x:Key="OpenBotPrimaryPill" TargetType="Button">
            <Setter Property="Background" Value="#FFF8DAE4"/>
            <Setter Property="Foreground" Value="#FF232323"/>
            <Setter Property="FontSize" Value="12"/>
            <Setter Property="FontWeight" Value="Bold"/>
            <Setter Property="Padding" Value="15,8"/>
            <Setter Property="Cursor" Value="Hand"/>
            <Setter Property="Template">
                <Setter.Value>
                    <ControlTemplate TargetType="Button">
                        <Border x:Name="pill" Background="{TemplateBinding Background}" CornerRadius="999" Padding="{TemplateBinding Padding}">
                            <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
                        </Border>
                        <ControlTemplate.Triggers>
                            <Trigger Property="IsMouseOver" Value="True">
                                <Setter TargetName="pill" Property="Background" Value="#FFFFFFFF"/>
                            </Trigger>
                            <Trigger Property="IsPressed" Value="True">
                                <Setter TargetName="pill" Property="Background" Value="#FFD1B6AC"/>
                            </Trigger>
                        </ControlTemplate.Triggers>
                    </ControlTemplate>
                </Setter.Value>
            </Setter>
        </Style>

        <Style x:Key="OpenBotGhostPill" TargetType="Button">
            <Setter Property="Background" Value="#B8232323"/>
            <Setter Property="Foreground" Value="#FFD1B6AC"/>
            <Setter Property="BorderBrush" Value="#40D1B6AC"/>
            <Setter Property="BorderThickness" Value="1"/>
            <Setter Property="FontSize" Value="12"/>
            <Setter Property="FontWeight" Value="SemiBold"/>
            <Setter Property="Padding" Value="13,8"/>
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
                                <Setter TargetName="pill" Property="Background" Value="#E6232323"/>
                                <Setter TargetName="pill" Property="BorderBrush" Value="#70F8DAE4"/>
                                <Setter Property="Foreground" Value="#FFF8F4F2"/>
                            </Trigger>
                        </ControlTemplate.Triggers>
                    </ControlTemplate>
                </Setter.Value>
            </Setter>
        </Style>

        <Style x:Key="OpenBotCloseIcon" TargetType="Button">
            <Setter Property="Background" Value="#60232323"/>
            <Setter Property="Foreground" Value="#FFD1B6AC"/>
            <Setter Property="BorderBrush" Value="#30F8DAE4"/>
            <Setter Property="BorderThickness" Value="1"/>
            <Setter Property="Width" Value="26"/>
            <Setter Property="Height" Value="26"/>
            <Setter Property="Cursor" Value="Hand"/>
            <Setter Property="Template">
                <Setter.Value>
                    <ControlTemplate TargetType="Button">
                        <Border x:Name="bd" Background="{TemplateBinding Background}"
                                BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="{TemplateBinding BorderThickness}"
                                CornerRadius="999">
                            <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
                        </Border>
                        <ControlTemplate.Triggers>
                            <Trigger Property="IsMouseOver" Value="True">
                                <Setter TargetName="bd" Property="Background" Value="#BA232323"/>
                                <Setter TargetName="bd" Property="BorderBrush" Value="#75F8DAE4"/>
                                <Setter Property="Foreground" Value="#FFF8F4F2"/>
                            </Trigger>
                        </ControlTemplate.Triggers>
                    </ControlTemplate>
                </Setter.Value>
            </Setter>
        </Style>
    </Window.Resources>

    <Border Margin="14" CornerRadius="28" BorderThickness="1.5" ClipToBounds="True">
        <Border.Background>
            <LinearGradientBrush StartPoint="0,0" EndPoint="0.2,1">
                <GradientStop Color="$shellTopColor" Offset="0.0"/>
                <GradientStop Color="$shellMidColor" Offset="0.48"/>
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
            <DropShadowEffect BlurRadius="32" ShadowDepth="10" Opacity="0.62" Color="#120D0B"/>
        </Border.Effect>

        <Grid>
            <Grid.RowDefinitions>
                <RowDefinition Height="Auto"/>
                <RowDefinition Height="Auto"/>
                <RowDefinition Height="4"/>
            </Grid.RowDefinitions>

            <Ellipse Grid.Row="0" Grid.RowSpan="2" Width="170" Height="140" HorizontalAlignment="Right" VerticalAlignment="Top"
                     Margin="0,-30,-25,0" IsHitTestVisible="False">
                <Ellipse.Fill>
                    <RadialGradientBrush>
                        <GradientStop Color="#44F8DAE4" Offset="0.0"/>
                        <GradientStop Color="#00F8DAE4" Offset="1.0"/>
                    </RadialGradientBrush>
                </Ellipse.Fill>
            </Ellipse>

            <Grid x:Name="HeaderDragArea" Grid.Row="0" Margin="16,15,14,10" Background="Transparent">
                <Grid.ColumnDefinitions>
                    <ColumnDefinition Width="Auto"/>
                    <ColumnDefinition Width="*"/>
                    <ColumnDefinition Width="Auto"/>
                    <ColumnDefinition Width="Auto"/>
                </Grid.ColumnDefinitions>

                <Border Grid.Column="0" Width="34" Height="34" CornerRadius="17" Margin="0,0,11,0" VerticalAlignment="Center"
                        BorderBrush="#80FFFFFF" BorderThickness="1">
                    <Border.Background>
                        <RadialGradientBrush GradientOrigin="0.35,0.3" Center="0.5,0.5">
                            <GradientStop Color="#FFFFFFFF" Offset="0.0"/>
                            <GradientStop Color="#FFF8DAE4" Offset="0.58"/>
                            <GradientStop Color="#FFD1B6AC" Offset="1.0"/>
                        </RadialGradientBrush>
                    </Border.Background>
                    <Border.Effect>
                        <DropShadowEffect BlurRadius="14" ShadowDepth="0" Opacity="0.55" Color="#F8DAE4"/>
                    </Border.Effect>
                    <StackPanel Orientation="Horizontal" HorizontalAlignment="Center" VerticalAlignment="Center">
                        <Ellipse Width="4" Height="6.5" Fill="#232323" Margin="0,0,4,0"/>
                        <Ellipse Width="4" Height="6.5" Fill="#232323"/>
                    </StackPanel>
                </Border>

                <StackPanel Grid.Column="1" VerticalAlignment="Center">
                    <TextBlock x:Name="TxtContact" Foreground="#F8F4F2" FontSize="15" FontWeight="SemiBold" TextTrimming="CharacterEllipsis"/>
                    <StackPanel Orientation="Horizontal" Margin="0,2,0,0" VerticalAlignment="Center">
                        <Ellipse Width="6" Height="6" Fill="#F8DAE4" Margin="0,0,6,0" VerticalAlignment="Center"/>
                        <TextBlock Text="Copiloto WhatsApp · Sonnet 4.6" Foreground="#F8DAE4" FontSize="11" FontWeight="Medium"/>
                    </StackPanel>
                </StackPanel>

                <Border Grid.Column="2" x:Name="BadgeTimer" Background="#8A3A2F29" BorderBrush="#48F8DAE4" BorderThickness="1"
                        CornerRadius="999" Padding="10,4" VerticalAlignment="Center" Margin="8,0,7,0">
                    <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
                        <Ellipse x:Name="DotTimer" Width="6.5" Height="6.5" Fill="#F8DAE4" Margin="0,0,5.5,0" VerticalAlignment="Center"/>
                        <TextBlock x:Name="TxtTimer" Text="30s" Foreground="#F8F4F2" FontSize="11" FontWeight="SemiBold"/>
                    </StackPanel>
                </Border>

                <Button x:Name="BtnCloseX" Grid.Column="3" Style="{StaticResource OpenBotCloseIcon}" VerticalAlignment="Center" ToolTip="Ignorar (Esc)">
                    <TextBlock Text="✕" FontSize="10" FontWeight="Bold"/>
                </Button>
            </Grid>

            <StackPanel Grid.Row="1" Margin="15,0,15,14">
                <Border Background="$ctxBgColor" BorderBrush="$ctxBorderColor" BorderThickness="1" CornerRadius="18" Padding="13,10" Margin="0,0,0,10">
                    <StackPanel>
                        <TextBlock x:Name="TxtSummary" Foreground="#F8F4F2" FontSize="12.2" FontWeight="SemiBold" TextWrapping="Wrap" LineHeight="17"/>
                        <TextBlock x:Name="TxtIncoming" Foreground="#F8DAE4" FontSize="11.5" TextWrapping="Wrap" Margin="0,4,0,0" LineHeight="16"/>
                    </StackPanel>
                </Border>

                <Button x:Name="BtnFormal" Style="{StaticResource OpenBotOptionButton}" Margin="0,0,0,7">
                    <StackPanel>
                        <StackPanel Orientation="Horizontal" Margin="0,0,0,4" VerticalAlignment="Center">
                            <Border Background="#393939" BorderBrush="#30F8DAE4" BorderThickness="1" Width="20" Height="20" CornerRadius="10" Margin="0,0,7,0">
                                <TextBlock Text="1" Foreground="#F8DAE4" FontSize="10.5" FontWeight="Bold" HorizontalAlignment="Center" VerticalAlignment="Center"/>
                            </Border>
                            <TextBlock Text="Formal" Foreground="#F8DAE4" FontSize="11" FontWeight="SemiBold" VerticalAlignment="Center"/>
                        </StackPanel>
                        <TextBlock x:Name="TxtFormal" Foreground="#F8F4F2" FontSize="12.5" TextWrapping="Wrap" LineHeight="18"/>
                    </StackPanel>
                </Button>

                <Button x:Name="BtnObjetiva" Style="{StaticResource OpenBotOptionButton}" Margin="0,0,0,7">
                    <StackPanel>
                        <StackPanel Orientation="Horizontal" Margin="0,0,0,4" VerticalAlignment="Center">
                            <Border Background="#393939" BorderBrush="#30F8DAE4" BorderThickness="1" Width="20" Height="20" CornerRadius="10" Margin="0,0,7,0">
                                <TextBlock Text="2" Foreground="#F8DAE4" FontSize="10.5" FontWeight="Bold" HorizontalAlignment="Center" VerticalAlignment="Center"/>
                            </Border>
                            <TextBlock Text="Objetiva" Foreground="#D1B6AC" FontSize="11" FontWeight="SemiBold" VerticalAlignment="Center"/>
                        </StackPanel>
                        <TextBlock x:Name="TxtObjetiva" Foreground="#F8F4F2" FontSize="12.5" TextWrapping="Wrap" LineHeight="18"/>
                    </StackPanel>
                </Button>

                <Button x:Name="BtnCordial" Style="{StaticResource OpenBotOptionButton}" Margin="0,0,0,10">
                    <StackPanel>
                        <StackPanel Orientation="Horizontal" Margin="0,0,0,4" VerticalAlignment="Center">
                            <Border Background="#393939" BorderBrush="#30F8DAE4" BorderThickness="1" Width="20" Height="20" CornerRadius="10" Margin="0,0,7,0">
                                <TextBlock Text="3" Foreground="#F8DAE4" FontSize="10.5" FontWeight="Bold" HorizontalAlignment="Center" VerticalAlignment="Center"/>
                            </Border>
                            <TextBlock Text="Cordial" Foreground="#C4A8A1" FontSize="11" FontWeight="SemiBold" VerticalAlignment="Center"/>
                        </StackPanel>
                        <TextBlock x:Name="TxtCordial" Foreground="#F8F4F2" FontSize="12.5" TextWrapping="Wrap" LineHeight="18"/>
                    </StackPanel>
                </Button>

                <Grid>
                    <Grid.ColumnDefinitions>
                        <ColumnDefinition Width="*"/>
                        <ColumnDefinition Width="Auto"/>
                        <ColumnDefinition Width="Auto"/>
                    </Grid.ColumnDefinitions>

                    <Border Grid.Column="0" x:Name="InputShell" Background="#E6232323" BorderBrush="#38D1B6AC" BorderThickness="1" CornerRadius="18" Padding="13,0">
                        <Grid>
                            <TextBlock x:Name="TxtPlaceholder" Text="Digitar resposta..." Foreground="#A59493" FontSize="12"
                                       VerticalAlignment="Center" IsHitTestVisible="False"/>
                            <TextBox x:Name="TxtCustom" Background="Transparent" Foreground="#F8F4F2" BorderThickness="0"
                                     FontSize="12" CaretBrush="#F8DAE4" VerticalContentAlignment="Center" Padding="0,8"/>
                        </Grid>
                    </Border>

                    <Button x:Name="BtnSendCustom" Grid.Column="1" Content="Enviar" Style="{StaticResource OpenBotPrimaryPill}" Margin="7,0,0,0"/>
                    <Button x:Name="BtnIgnore" Grid.Column="2" Content="Ignorar" Style="{StaticResource OpenBotGhostPill}" Margin="6,0,0,0"/>
                </Grid>

                <TextBlock x:Name="TxtStatus" Text="Ignora automaticamente em 30s · pausa se voce digitar"
                           Foreground="#F8DAE4" Opacity="0.88" FontSize="10.5" Margin="4,8,0,0" TextTrimming="CharacterEllipsis"/>
            </StackPanel>

            <Border Grid.Row="2" CornerRadius="0,0,26,26" ClipToBounds="True" Background="#55232323">
                <ProgressBar x:Name="ProgressTimer" Height="4" Minimum="0" Maximum="100" Value="100"
                             Foreground="#F8DAE4" Background="Transparent" BorderThickness="0"/>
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
$brAccent = $brushConv.ConvertFromString("#F8DAE4")
$brWarn = $brushConv.ConvertFromString("#FFBA6B")
$brWarnSoft = $brushConv.ConvertFromString("#42311E")
$brWarnBorder = $brushConv.ConvertFromString("#7A5834")
$brSuccess = $brushConv.ConvertFromString("#F8DAE4")
$brBadgeBg = $brushConv.ConvertFromString("#8A3A2F29")
$brBadgeBorder = $brushConv.ConvertFromString("#48F8DAE4")
$brTextSec = $brushConv.ConvertFromString("#F8F4F2")
$brTextDim = $brushConv.ConvertFromString("#F8DAE4")
$brInputBorder = $brushConv.ConvertFromString("#38D1B6AC")
$brInputFocus = $brushConv.ConvertFromString("#F8DAE4")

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
    try {
        $cursorPt = [System.Windows.Forms.Cursor]::Position
        $screenObj = [System.Windows.Forms.Screen]::FromPoint($cursorPt)
        $wa = $screenObj.WorkingArea
        $source = [System.Windows.PresentationSource]::FromVisual($window)
        if ($null -ne $source -and $null -ne $source.CompositionTarget) {
            $matrix = $source.CompositionTarget.TransformFromDevice
            $bottomRight = $matrix.Transform([System.Windows.Point]::new($wa.Right, $wa.Bottom))
            $window.Left = $bottomRight.X - $window.ActualWidth - 6
            $window.Top = $bottomRight.Y - $window.ActualHeight - 6
        } else {
            $workArea = [System.Windows.SystemParameters]::WorkArea
            $window.Left = $workArea.Right - $window.ActualWidth - 6
            $window.Top = $workArea.Bottom - $window.ActualHeight - 6
        }
    } catch {
        $workArea = [System.Windows.SystemParameters]::WorkArea
        $window.Left = $workArea.Right - $window.ActualWidth - 6
        $window.Top = $workArea.Bottom - $window.ActualHeight - 6
    }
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

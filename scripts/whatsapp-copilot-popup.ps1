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

# Benign standard Windows idle/cursor APIs (GetLastInputInfo + GetCursorPos + GetForegroundWindow + DWM Acrylic Glass)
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

    [StructLayout(LayoutKind.Sequential)]
    private struct ACCENT_POLICY {
        public int AccentState;
        public int AccentFlags;
        public uint GradientColor;
        public int AnimationId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WINCOMPATTRDATA {
        public int Attribute;
        public IntPtr Data;
        public int SizeOfData;
    }

    [DllImport("user32.dll")]
    private static extern int SetWindowCompositionAttribute(IntPtr hwnd, ref WINCOMPATTRDATA data);

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref uint attrValue, int attrSize);

    public static void EnableTranslucentGlass(IntPtr hwnd) {
        if (hwnd == IntPtr.Zero) return;
        try {
            int darkMode = 1; // DWMWA_USE_IMMERSIVE_DARK_MODE
            DwmSetWindowAttribute(hwnd, 20, ref darkMode, sizeof(int));
        } catch {}
        try {
            int cornerPref = 2; // DWMWCP_ROUND (8px hardware antialiased corners)
            DwmSetWindowAttribute(hwnd, 33, ref cornerPref, sizeof(int));
        } catch {}
        try {
            uint borderNone = 0xFFFFFFFE; // DWMWA_COLOR_NONE (avoid double border with WPF specular border)
            DwmSetWindowAttribute(hwnd, 34, ref borderNone, sizeof(uint));
        } catch {}
        try {
            ACCENT_POLICY accent = new ACCENT_POLICY();
            accent.AccentState = 4; // ACCENT_ENABLE_ACRYLICBLURBEHIND
            accent.AccentFlags = 0;
            accent.GradientColor = 0x7014141A; // Translucent dark frosted glass (44% alpha)
            int size = Marshal.SizeOf(accent);
            IntPtr ptr = Marshal.AllocHGlobal(size);
            try {
                Marshal.StructureToPtr(accent, ptr, false);
                WINCOMPATTRDATA data = new WINCOMPATTRDATA();
                data.Attribute = 19; // WCA_ACCENT_POLICY
                data.Data = ptr;
                data.SizeOfData = size;
                SetWindowCompositionAttribute(hwnd, ref data);
            } finally {
                Marshal.FreeHGlobal(ptr);
            }
        } catch {}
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

$shellTopColor = if ($useGlass) { "#3422222A" } else { "#FF1A1A1A" }
$shellMidColor = if ($useGlass) { "#4016161C" } else { "#FF17171A" }
$shellBotColor = if ($useGlass) { "#4E101015" } else { "#FF141416" }
$shellBorderTop = if ($useGlass) { "#52FFFFFF" } else { "#FF2E2E32" }
$shellBorderMid = if ($useGlass) { "#24FFFFFF" } else { "#FF28282C" }
$shellBorderBot = if ($useGlass) { "#16FFFFFF" } else { "#FF242428" }
$optBgColor = if ($useGlass) { "#BF18181C" } else { "#FF212124" }
$optBorderColor = if ($useGlass) { "#24FFFFFF" } else { "#FF2E2E32" }
$ctxBgColor = if ($useGlass) { "#96141418" } else { "#FF141416" }
$ctxBorderColor = if ($useGlass) { "#20FFFFFF" } else { "#FF26262A" }

[xml]$xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="OpenBot - Copiloto WhatsApp"
        Width="432"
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
            <Setter Property="Padding" Value="11,9"/>
            <Setter Property="HorizontalContentAlignment" Value="Stretch"/>
            <Setter Property="Cursor" Value="Hand"/>
            <Setter Property="Template">
                <Setter.Value>
                    <ControlTemplate TargetType="Button">
                        <Border x:Name="card"
                                Background="{TemplateBinding Background}"
                                BorderBrush="{TemplateBinding BorderBrush}"
                                BorderThickness="{TemplateBinding BorderThickness}"
                                CornerRadius="10"
                                Padding="{TemplateBinding Padding}">
                            <ContentPresenter/>
                        </Border>
                        <ControlTemplate.Triggers>
                            <Trigger Property="IsMouseOver" Value="True">
                                <Setter TargetName="card" Property="Background" Value="#D8222228"/>
                                <Setter TargetName="card" Property="BorderBrush" Value="#48FFFFFF"/>
                            </Trigger>
                            <Trigger Property="IsPressed" Value="True">
                                <Setter TargetName="card" Property="Background" Value="#EC2A2A32"/>
                                <Setter TargetName="card" Property="BorderBrush" Value="#8BDEE8"/>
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
            <Setter Property="Height" Value="34"/>
            <Setter Property="Padding" Value="16,0"/>
            <Setter Property="Cursor" Value="Hand"/>
            <Setter Property="Template">
                <Setter.Value>
                    <ControlTemplate TargetType="Button">
                        <Border x:Name="pill" Background="{TemplateBinding Background}" CornerRadius="17" Padding="{TemplateBinding Padding}">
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
            <Setter Property="Background" Value="$optBgColor"/>
            <Setter Property="Foreground" Value="#DCDCDC"/>
            <Setter Property="BorderBrush" Value="$optBorderColor"/>
            <Setter Property="BorderThickness" Value="1"/>
            <Setter Property="FontSize" Value="12"/>
            <Setter Property="FontWeight" Value="Medium"/>
            <Setter Property="Height" Value="34"/>
            <Setter Property="Padding" Value="14,0"/>
            <Setter Property="Cursor" Value="Hand"/>
            <Setter Property="Template">
                <Setter.Value>
                    <ControlTemplate TargetType="Button">
                        <Border x:Name="pill" Background="{TemplateBinding Background}"
                                BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="{TemplateBinding BorderThickness}"
                                CornerRadius="17" Padding="{TemplateBinding Padding}">
                            <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
                        </Border>
                        <ControlTemplate.Triggers>
                            <Trigger Property="IsMouseOver" Value="True">
                                <Setter TargetName="pill" Property="Background" Value="#D824242B"/>
                                <Setter TargetName="pill" Property="BorderBrush" Value="#42FFFFFF"/>
                                <Setter Property="Foreground" Value="#FFFFFF"/>
                            </Trigger>
                        </ControlTemplate.Triggers>
                    </ControlTemplate>
                </Setter.Value>
            </Setter>
        </Style>

        <Style x:Key="OpenBotCloseIcon" TargetType="Button">
            <Setter Property="Background" Value="#1FFFFFFF"/>
            <Setter Property="Foreground" Value="#D4D4D8"/>
            <Setter Property="Width" Value="24"/>
            <Setter Property="Height" Value="24"/>
            <Setter Property="Cursor" Value="Hand"/>
            <Setter Property="Template">
                <Setter.Value>
                    <ControlTemplate TargetType="Button">
                        <Border x:Name="bd" Background="{TemplateBinding Background}" CornerRadius="12">
                            <Path Stroke="{TemplateBinding Foreground}" StrokeThickness="1.5" StrokeStartLineCap="Round" StrokeEndLineCap="Round"
                                  Data="M 0,0 L 7,7 M 7,0 L 0,7" HorizontalAlignment="Center" VerticalAlignment="Center"/>
                        </Border>
                        <ControlTemplate.Triggers>
                            <Trigger Property="IsMouseOver" Value="True">
                                <Setter TargetName="bd" Property="Background" Value="#38FFFFFF"/>
                                <Setter Property="Foreground" Value="#FFFFFF"/>
                            </Trigger>
                        </ControlTemplate.Triggers>
                    </ControlTemplate>
                </Setter.Value>
            </Setter>
        </Style>
    </Window.Resources>

    <!-- Outer Translucent Glass Shell: CornerRadius=8 matches Windows 11 DWMWCP_ROUND 1:1 so zero corners protrude -->
    <Border Margin="0" CornerRadius="8" BorderThickness="1">
        <Border.Background>
            <LinearGradientBrush StartPoint="0,0" EndPoint="0.2,1">
                <GradientStop Color="$shellTopColor" Offset="0.0"/>
                <GradientStop Color="$shellMidColor" Offset="0.45"/>
                <GradientStop Color="$shellBotColor" Offset="1.0"/>
            </LinearGradientBrush>
        </Border.Background>
        <Border.BorderBrush>
            <LinearGradientBrush StartPoint="0,0" EndPoint="0.3,1">
                <GradientStop Color="$shellBorderTop" Offset="0.0"/>
                <GradientStop Color="$shellBorderMid" Offset="0.5"/>
                <GradientStop Color="$shellBorderBot" Offset="1.0"/>
            </LinearGradientBrush>
        </Border.BorderBrush>

        <StackPanel Margin="14,13,14,12">
            <!-- Header -->
            <Grid x:Name="HeaderDragArea" Margin="0,0,0,10" Background="Transparent">
                <Grid.ColumnDefinitions>
                    <ColumnDefinition Width="Auto"/>
                    <ColumnDefinition Width="*"/>
                    <ColumnDefinition Width="Auto"/>
                    <ColumnDefinition Width="Auto"/>
                </Grid.ColumnDefinitions>

                <!-- Authentic OpenBot Squircle Logo -->
                <Border Grid.Column="0" Width="32" Height="32" CornerRadius="7" Background="#D6ADF2" Margin="0,0,10,0" VerticalAlignment="Center">
                    <Viewbox Width="32" Height="32" Stretch="Uniform">
                        <Canvas Width="240" Height="240">
                            <Rectangle Width="240" Height="240" Fill="Transparent"/>
                            <Path Fill="#040007" Data="M35.93 122.88L36.48 108.04L43.55 93.61L64.69 81.41L79.67 83.11L91.58 90.74L97.66 98.76L100.43 105.4L101.97 112.04L101.83 122.52L94.14 140.23L73.01 152.43L55.08 149.51L46.9 143.83L42.44 138.88L38.9 132.69Z M137.55 117.43L138.3 109.53L140.83 101.52L145.65 93.61L166.79 81.41L175.58 81.46L183.18 83.63L189.67 87.33L197.88 95.78L201.52 102.48L204.07 112.08L203.51 124.75L199.82 134.98L169.28 152.61L159.14 150.37L149.03 143.86L142.92 136.32L139.67 129.39Z"/>
                        </Canvas>
                    </Viewbox>
                </Border>

                <StackPanel Grid.Column="1" VerticalAlignment="Center">
                    <TextBlock x:Name="TxtContact" Foreground="#FFFFFF" FontSize="14" FontWeight="SemiBold" TextTrimming="CharacterEllipsis"/>
                    <StackPanel Orientation="Horizontal" Margin="0,1.5,0,0" VerticalAlignment="Center">
                        <Viewbox Width="11" Height="11" Margin="0,0,5,0" VerticalAlignment="Center">
                            <Canvas Width="248" Height="248">
                                <Path Fill="#D97757" Data="M52.4285 162.873L98.7844 136.879L99.5485 134.602L98.7844 133.334H96.4921L88.7237 132.862L62.2346 132.153L39.3113 131.207L17.0249 130.026L11.4214 128.844L6.2 121.873L6.7094 118.447L11.4214 115.257L18.171 115.847L33.0711 116.911L55.485 118.447L71.6586 119.392L95.728 121.873H99.5485L100.058 120.337L98.7844 119.392L97.7656 118.447L74.5877 102.732L49.4995 86.1905L36.3823 76.62L29.3779 71.7757L25.8121 67.2858L24.2839 57.3608L30.6515 50.2716L39.3113 50.8623L41.4763 51.4531L50.2636 58.1879L68.9842 72.7209L93.4357 90.6804L97.0015 93.6343L98.4374 92.6652L98.6571 91.9801L97.0015 89.2625L83.757 65.2772L69.621 40.8192L63.2534 30.6579L61.5978 24.632C60.9565 22.1032 60.579 20.0111 60.579 17.4246L67.8381 7.49965L71.9133 6.19995L81.7193 7.49965L85.7946 11.0443L91.9074 24.9865L101.714 46.8451L116.996 76.62L121.453 85.4816L123.873 93.6343L124.764 96.1155H126.292V94.6976L127.566 77.9197L129.858 57.3608L132.15 30.8942L132.915 23.4505L136.608 14.4708L143.994 9.62643L149.725 12.344L154.437 19.0788L153.8 23.4505L150.998 41.6463L145.522 70.1215L141.957 89.2625H143.994L146.414 86.7813L156.093 74.0206L172.266 53.698L179.398 45.6635L187.803 36.802L193.152 32.5484H203.34L210.726 43.6549L207.415 55.1159L196.972 68.3492L188.312 79.5739L175.896 96.2095L168.191 109.585L168.882 110.689L170.738 110.53L198.755 104.504L213.91 101.787L231.994 98.7149L240.144 102.496L241.036 106.395L237.852 114.311L218.495 119.037L195.826 123.645L162.07 131.592L161.696 131.893L162.137 132.547L177.36 133.925L183.855 134.279H199.774L229.447 136.524L237.215 141.605L241.8 147.867L241.036 152.711L229.065 158.737L213.019 154.956L175.45 145.977L162.587 142.787H160.805V143.85L171.502 154.366L191.242 172.089L215.82 195.011L217.094 200.682L213.91 205.172L210.599 204.699L188.949 188.394L180.544 181.069L161.696 165.118H160.422V166.772L164.752 173.152L187.803 207.771L188.949 218.405L187.294 221.832L181.308 223.959L174.813 222.777L161.187 203.754L147.305 182.486L136.098 163.345L134.745 164.2L128.075 235.42L125.019 239.082L117.887 241.8L111.902 237.31L108.718 229.984L111.902 215.452L115.722 196.547L118.779 181.541L121.58 162.873L123.291 156.636L123.14 156.219L121.773 156.449L107.699 175.752L86.304 204.699L69.3663 222.777L65.291 224.431L58.2867 220.768L58.9235 214.27L62.8713 208.48L86.304 178.705L100.44 160.155L109.551 149.507L109.462 147.967L108.959 147.924L46.6977 188.512L35.6182 189.93L30.7788 185.44L31.4156 178.115L33.7079 175.752L52.4285 162.873Z"/>
                            </Canvas>
                        </Viewbox>
                        <TextBlock Text="Copiloto WhatsApp · Sonnet 4.6" Foreground="#D4D4D8" FontSize="11" FontWeight="Medium"/>
                    </StackPanel>
                </StackPanel>

                <!-- Stadium Pill Timer (Height=24, CornerRadius=12) -->
                <Border Grid.Column="2" x:Name="BadgeTimer" Height="24" Background="#A818181C" BorderBrush="#28FFFFFF" BorderThickness="1"
                        CornerRadius="12" Padding="9,0" VerticalAlignment="Center" Margin="8,0,6,0">
                    <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
                        <Ellipse x:Name="DotTimer" Width="6" Height="6" Fill="#31CF76" Margin="0,0,5,0" VerticalAlignment="Center"/>
                        <TextBlock x:Name="TxtTimer" Text="30s" Foreground="#F4F4F6" FontSize="11" FontWeight="SemiBold" VerticalAlignment="Center"/>
                    </StackPanel>
                </Border>

                <Button x:Name="BtnCloseX" Grid.Column="3" Style="{StaticResource OpenBotCloseIcon}" VerticalAlignment="Center" ToolTip="Ignorar (Esc)"/>
            </Grid>

            <!-- Incoming Message Frosted Quote Well (with OpenBot Lavender Left Accent Bar) -->
            <Border Background="$ctxBgColor" BorderBrush="$ctxBorderColor" BorderThickness="1" CornerRadius="10" Padding="11,8.5" Margin="0,0,0,9">
                <Grid>
                    <Grid.ColumnDefinitions>
                        <ColumnDefinition Width="3"/>
                        <ColumnDefinition Width="*"/>
                    </Grid.ColumnDefinitions>
                    <Border Grid.Column="0" Background="#D6ADF2" CornerRadius="1.5" Margin="0,1,0,1"/>
                    <StackPanel Grid.Column="1" Margin="9,0,0,0">
                        <TextBlock x:Name="TxtSummary" Foreground="#FFFFFF" FontSize="12" FontWeight="SemiBold" TextWrapping="Wrap" LineHeight="16.5"/>
                        <TextBlock x:Name="TxtIncoming" Foreground="#D4D4D8" FontSize="11.5" TextWrapping="Wrap" Margin="0,3,0,0" LineHeight="15.5"/>
                    </StackPanel>
                </Grid>
            </Border>

            <!-- Option 1: Formal -->
            <Button x:Name="BtnFormal" Style="{StaticResource OpenBotOptionButton}" Margin="0,0,0,6">
                <Grid>
                    <Grid.ColumnDefinitions>
                        <ColumnDefinition Width="Auto"/>
                        <ColumnDefinition Width="*"/>
                    </Grid.ColumnDefinitions>
                    <Border Grid.Column="0" Width="22" Height="22" CornerRadius="6" Background="#228BDEE8" BorderBrush="#408BDEE8" BorderThickness="1" Margin="0,1,10,0" VerticalAlignment="Top">
                        <TextBlock Text="1" Foreground="#8BDEE8" FontSize="11" FontWeight="Bold" HorizontalAlignment="Center" VerticalAlignment="Center"/>
                    </Border>
                    <StackPanel Grid.Column="1">
                        <Grid Margin="0,0,0,2">
                            <TextBlock Text="Formal" Foreground="#8BDEE8" FontSize="11" FontWeight="SemiBold" HorizontalAlignment="Left"/>
                            <TextBlock Text="Tecla 1" Foreground="#8E8E93" FontSize="10" HorizontalAlignment="Right"/>
                        </Grid>
                        <TextBlock x:Name="TxtFormal" Foreground="#F4F4F6" FontSize="12.5" TextWrapping="Wrap" LineHeight="17.5"/>
                    </StackPanel>
                </Grid>
            </Button>

            <!-- Option 2: Objetiva -->
            <Button x:Name="BtnObjetiva" Style="{StaticResource OpenBotOptionButton}" Margin="0,0,0,6">
                <Grid>
                    <Grid.ColumnDefinitions>
                        <ColumnDefinition Width="Auto"/>
                        <ColumnDefinition Width="*"/>
                    </Grid.ColumnDefinitions>
                    <Border Grid.Column="0" Width="22" Height="22" CornerRadius="6" Background="#22FFFFFF" BorderBrush="#34FFFFFF" BorderThickness="1" Margin="0,1,10,0" VerticalAlignment="Top">
                        <TextBlock Text="2" Foreground="#FFFFFF" FontSize="11" FontWeight="Bold" HorizontalAlignment="Center" VerticalAlignment="Center"/>
                    </Border>
                    <StackPanel Grid.Column="1">
                        <Grid Margin="0,0,0,2">
                            <TextBlock Text="Objetiva" Foreground="#E4E4E7" FontSize="11" FontWeight="SemiBold" HorizontalAlignment="Left"/>
                            <TextBlock Text="Tecla 2" Foreground="#8E8E93" FontSize="10" HorizontalAlignment="Right"/>
                        </Grid>
                        <TextBlock x:Name="TxtObjetiva" Foreground="#F4F4F6" FontSize="12.5" TextWrapping="Wrap" LineHeight="17.5"/>
                    </StackPanel>
                </Grid>
            </Button>

            <!-- Option 3: Cordial -->
            <Button x:Name="BtnCordial" Style="{StaticResource OpenBotOptionButton}" Margin="0,0,0,10">
                <Grid>
                    <Grid.ColumnDefinitions>
                        <ColumnDefinition Width="Auto"/>
                        <ColumnDefinition Width="*"/>
                    </Grid.ColumnDefinitions>
                    <Border Grid.Column="0" Width="22" Height="22" CornerRadius="6" Background="#24D6ADF2" BorderBrush="#42D6ADF2" BorderThickness="1" Margin="0,1,10,0" VerticalAlignment="Top">
                        <TextBlock Text="3" Foreground="#D6ADF2" FontSize="11" FontWeight="Bold" HorizontalAlignment="Center" VerticalAlignment="Center"/>
                    </Border>
                    <StackPanel Grid.Column="1">
                        <Grid Margin="0,0,0,2">
                            <TextBlock Text="Cordial" Foreground="#D6ADF2" FontSize="11" FontWeight="SemiBold" HorizontalAlignment="Left"/>
                            <TextBlock Text="Tecla 3" Foreground="#8E8E93" FontSize="10" HorizontalAlignment="Right"/>
                        </Grid>
                        <TextBlock x:Name="TxtCordial" Foreground="#F4F4F6" FontSize="12.5" TextWrapping="Wrap" LineHeight="17.5"/>
                    </StackPanel>
                </Grid>
            </Button>

            <!-- Unified Stadium Pill Composer Row (Height=34, CornerRadius=17) -->
            <Grid>
                <Grid.ColumnDefinitions>
                    <ColumnDefinition Width="*"/>
                    <ColumnDefinition Width="Auto"/>
                    <ColumnDefinition Width="Auto"/>
                </Grid.ColumnDefinitions>

                <Border Grid.Column="0" x:Name="InputShell" Height="34" Background="$optBgColor" BorderBrush="$optBorderColor" BorderThickness="1" CornerRadius="17" Padding="13,0">
                    <Grid>
                        <TextBlock x:Name="TxtPlaceholder" Text="Digitar resposta..." Foreground="#9CA3AF" FontSize="12"
                                   VerticalAlignment="Center" IsHitTestVisible="False"/>
                        <TextBox x:Name="TxtCustom" Background="Transparent" Foreground="#FFFFFF" BorderThickness="0"
                                 FontSize="12" CaretBrush="#F0F0F0" VerticalContentAlignment="Center" Padding="0"/>
                    </Grid>
                </Border>

                <Button x:Name="BtnSendCustom" Grid.Column="1" Content="Enviar" Style="{StaticResource OpenBotPrimaryPill}" Margin="6,0,0,0"/>
                <Button x:Name="BtnIgnore" Grid.Column="2" Content="Ignorar" Style="{StaticResource OpenBotGhostPill}" Margin="5,0,0,0"/>
            </Grid>

            <!-- Footer Status & Clean Rounded Progress Track -->
            <TextBlock x:Name="TxtStatus" Text="Ignora automaticamente em 30s · pausa se voce digitar"
                       Foreground="#D4D4D8" FontSize="10.5" Margin="3,8,0,6" TextTrimming="CharacterEllipsis"/>

            <Border x:Name="ProgressTrack" Height="3" CornerRadius="1.5" Background="#24FFFFFF" ClipToBounds="True">
                <Border x:Name="ProgressFill" Height="3" CornerRadius="1.5" HorizontalAlignment="Left" Width="402" Background="#007CF7"/>
            </Border>
        </StackPanel>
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
$progressTrack = $window.FindName("ProgressTrack")
$progressFill = $window.FindName("ProgressFill")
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
$brWarnSoft = $brushConv.ConvertFromString("#44FF9412")
$brWarnBorder = $brushConv.ConvertFromString("#88FF9412")
$brSuccess = $brushConv.ConvertFromString("#31CF76")
$brBadgeBg = $brushConv.ConvertFromString("#A818181C")
$brBadgeBorder = $brushConv.ConvertFromString("#28FFFFFF")
$brTextSec = $brushConv.ConvertFromString("#F4F4F6")
$brTextDim = $brushConv.ConvertFromString("#D4D4D8")
$brInputBorder = $brushConv.ConvertFromString("#24FFFFFF")
$brInputFocus = $brushConv.ConvertFromString("#66FFFFFF")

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

$window.Add_SourceInitialized({
    if ($useGlass) {
        try {
            $interop = New-Object System.Windows.Interop.WindowInteropHelper($window)
            [UserActivityMonitor]::EnableTranslucentGlass($interop.Handle)
        } catch {}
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
            $window.Left = $bottomRight.X - $window.ActualWidth - 10
            $window.Top = $bottomRight.Y - $window.ActualHeight - 10
        } else {
            $workArea = [System.Windows.SystemParameters]::WorkArea
            $window.Left = $workArea.Right - $window.ActualWidth - 10
            $window.Top = $workArea.Bottom - $window.ActualHeight - 10
        }
    } catch {
        $workArea = [System.Windows.SystemParameters]::WorkArea
        $window.Left = $workArea.Right - $window.ActualWidth - 10
        $window.Top = $workArea.Bottom - $window.ActualHeight - 10
    }
    $trackWidth = if ($progressTrack.ActualWidth -gt 0) { $progressTrack.ActualWidth } else { 402.0 }
    $progressFill.Width = $trackWidth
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
        $progressFill.Background = $brWarn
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
    $progressFill.Background = $brAccent
    $trackWidth = if ($progressTrack.ActualWidth -gt 0) { $progressTrack.ActualWidth } else { 402.0 }
    $progressFill.Width = [Math]::Max(0.0, ($state.remainingMs / $state.totalMs) * $trackWidth)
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

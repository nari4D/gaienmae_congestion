# Read an image with the OCR built into Windows.
# Writes <OutBase>.json (size, words with boxes) and <OutBase>.raw (BGRA pixels).
param([Parameter(Mandatory=$true)][string]$Image, [Parameter(Mandatory=$true)][string]$OutBase)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
function Wait-Async($op, $type) { $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); $t.Wait(); $t.Result }

$file    = Wait-Async ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Image)) ([Windows.Storage.StorageFile])
$stream  = Wait-Async ($file.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType])
$decoder = Wait-Async ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])

$w = $decoder.PixelWidth; $h = $decoder.PixelHeight
$max = [Math]::Min(2400, [Windows.Media.Ocr.OcrEngine]::MaxImageDimension - 120)
$scale = $max / [Math]::Max($w, $h)
if ($scale -gt 2) { $scale = 2 }
$tr = New-Object Windows.Graphics.Imaging.BitmapTransform
$tr.ScaledWidth = [uint32][Math]::Round($w * $scale); $tr.ScaledHeight = [uint32][Math]::Round($h * $scale)
$tr.InterpolationMode = [Windows.Graphics.Imaging.BitmapInterpolationMode]::Fant
$px = Wait-Async ($decoder.GetPixelDataAsync([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, [Windows.Graphics.Imaging.BitmapAlphaMode]::Straight, $tr, [Windows.Graphics.Imaging.ExifOrientationMode]::IgnoreExifOrientation, [Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage)) ([Windows.Graphics.Imaging.PixelDataProvider])
$bytes = $px.DetachPixelData()
# Put transparent images on white (black text on transparency would vanish)
Add-Type -TypeDefinition 'public static class Flat { public static void White(byte[] b) { for (int i = 0; i < b.Length; i += 4) { int a = b[i+3]; if (a == 255) continue; for (int k = 0; k < 3; k++) b[i+k] = (byte)((b[i+k]*a + 255*(255-a))/255); b[i+3] = 255; } } public static void Pad(byte[] s, int sw, int sh, byte[] d, int tw, int pad) { for (int i = 0; i < d.Length; i++) d[i] = 255; for (int y = 0; y < sh; y++) System.Buffer.BlockCopy(s, y*sw*4, d, ((y+pad)*tw+pad)*4, sw*4); } }'
[Flat]::White($bytes)
# Add a white margin: characters touching the image edge are not recognized
$pad = 60; $sw = [int]$tr.ScaledWidth; $sh = [int]$tr.ScaledHeight; $tw = $sw + 2 * $pad; $th = $sh + 2 * $pad
$out = New-Object byte[] ($tw * $th * 4)
[Flat]::Pad($bytes, $sw, $sh, $out, $tw, $pad)
$bytes = $out
[IO.File]::WriteAllBytes("$OutBase.raw", $bytes)
$null = [System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeBufferExtensions]
$buf = [System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeBufferExtensions]::AsBuffer($bytes)
$bmp = [Windows.Graphics.Imaging.SoftwareBitmap]::CreateCopyFromBuffer($buf, [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, $tw, $th)

$words = @()
$langs = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag }
foreach ($tag in $langs) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language $tag))
    if (-not $engine) { continue }
    $r = Wait-Async ($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])
    $n = 0
    foreach ($line in $r.Lines) { foreach ($wd in $line.Words) { $b = $wd.BoundingRect
        $words += @{ lang = $tag; line = $n; text = $wd.Text; x = [Math]::Round($b.X); y = [Math]::Round($b.Y); w = [Math]::Round($b.Width); h = [Math]::Round($b.Height) } }; $n++ }
}
$json = @{ width = $tw; height = $th; langs = @($langs); words = @($words) } | ConvertTo-Json -Depth 4 -Compress
[IO.File]::WriteAllText("$OutBase.json", $json, (New-Object Text.UTF8Encoding $false))

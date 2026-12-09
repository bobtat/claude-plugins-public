# Shows one Windows toast for pr-watch. Reads {"title": "...", "body": "..."}
# from standard input, so no text ever passes through the command line. The
# text goes into the toast XML through InnerText, never by concatenation.
# Exits 1 with a one-line message on any failure.
$ErrorActionPreference = 'Stop'
try {
    $raw = [Console]::In.ReadToEnd()
    $note = $raw | ConvertFrom-Json
    $title = [string]$note.title
    $body = [string]$note.body
    if ([string]::IsNullOrWhiteSpace($title) -or [string]::IsNullOrWhiteSpace($body)) {
        throw 'expected a title and a body'
    }

    [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
    [void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]

    $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
    $toast = $xml.CreateElement('toast')
    $visual = $xml.CreateElement('visual')
    $binding = $xml.CreateElement('binding')
    $binding.SetAttribute('template', 'ToastGeneric')
    foreach ($line in @($title, $body)) {
        $text = $xml.CreateElement('text')
        $text.InnerText = $line
        [void]$binding.AppendChild($text)
    }
    [void]$visual.AppendChild($binding)
    [void]$toast.AppendChild($visual)
    [void]$xml.AppendChild($toast)

    # Windows PowerShell's own app id: a toast needs a registered app to show under.
    $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
    $notification = New-Object Windows.UI.Notifications.ToastNotification $xml
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($notification)
    exit 0
} catch {
    $message = ($_.Exception.Message -split "`r?`n")[0]
    [Console]::Error.WriteLine("toast: $message")
    exit 1
}

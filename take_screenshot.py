#!/usr/bin/env python3
"""Take screenshots via Chrome DevTools Protocol"""
import json, base64, time, sys, subprocess, re
import websocket

def screenshot(url, output_path, width=1400, height=900, wait=3):
    # Launch chromium with remote debugging
    proc = subprocess.Popen([
        'chromium-browser', '--headless', '--no-sandbox', '--disable-gpu',
        '--remote-debugging-port=9222', '--window-size=%d,%d' % (width, height),
        'about:blank'
    ], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    
    time.sleep(2)  # wait for chromium to start
    
    try:
        # Get websocket URL
        import urllib.request
        resp = urllib.request.urlopen('http://127.0.0.1:9222/json')
        tabs = json.loads(resp.read())
        ws_url = tabs[0]['webSocketDebuggerUrl']
        
        ws = websocket.create_connection(ws_url, timeout=15)
        
        # Navigate to page
        ws.send(json.dumps({
            'id': 1,
            'method': 'Page.navigate',
            'params': {'url': url}
        }))
        ws.recv()  # ack
        
        # Wait for page load + JS rendering
        time.sleep(wait)
        
        # Set viewport
        ws.send(json.dumps({
            'id': 2,
            'method': 'Emulation.setDeviceMetricsOverride',
            'params': {
                'width': width, 'height': height,
                'deviceScaleFactor': 1, 'mobile': False
            }
        }))
        ws.recv()
        
        time.sleep(1)
        
        # Capture screenshot
        ws.send(json.dumps({
            'id': 3,
            'method': 'Page.captureScreenshot',
            'params': {'format': 'png'}
        }))
        result = json.loads(ws.recv())
        
        # Save
        img_data = base64.b64decode(result['result']['data'])
        with open(output_path, 'wb') as f:
            f.write(img_data)
        
        print('Saved: %s (%d bytes)' % (output_path, len(img_data)))
        ws.close()
    finally:
        proc.terminate()
        proc.wait()

if __name__ == '__main__':
    pages = [
        ('http://localhost:3456/', '/home/teams-monitor/docs/screenshots/teams-dashboard.png'),
        ('http://localhost:3456/sessions', '/home/teams-monitor/docs/screenshots/sessions-page.png'),
    ]
    for url, path in pages:
        try:
            screenshot(url, path)
        except Exception as e:
            print('Error for %s: %s' % (url, e))

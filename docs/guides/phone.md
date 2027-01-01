# UAS on your phone

Your phone can open the UAS of your computer. You chat on the phone, and the computer does the work.

There are two ways in. **Through the UAS site** works everywhere: the phone and the computer only need internet. **Over Tailscale** needs Tailscale on both, with the same account, but then the two talk directly and nothing goes by the site.

1. On the computer, in UAS: **Settings › Basics › Phone**. Tick **Use UAS on your phone**.
2. Scan the code with the camera of the phone and open the link.
   - With Tailscale on both devices, a second code appears under the first: scan that one instead, and the traffic goes over Tailscale.
3. Add the icon. iPhone: in Safari, **Share › Add to Home Screen**. Android: in Chrome, **⋮ › Add to Home screen**.

The computer must stay on, with UAS running. On Android, the icon can open UAS inside Chrome, with the address bar.

Through the site, the phone waits for the computer when the phone was away for a while: the computer listens in its own rhythm, so after a quiet time the page takes a moment, then everything is fast again. Very big files (an installer, a large picture) are too big for this way: download them on the computer, or use Tailscale.

**Keep the code secret.** Who has it can read your chats and run commands on your computer. If you lose the phone, turn the switch off: the old code never works again. When you turn it on again, delete the old icon and scan the new code.

The phone cannot stop UAS, and it cannot turn phone access on or off. On the way through the site, the traffic passes by the UAS site (and its queue) in code, but the pass stays behind the `#` of the address: the site never has it, and it is the computer that checks it. For full privacy, use the Tailscale way.

You can also run the relay yourself: set `UAS_RELAY_URL` to your own site and the code goes there instead.

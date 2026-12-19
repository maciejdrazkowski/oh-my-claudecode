# Hardening changes

## Hardening menu

Offer only the items that fit the posture. Each change waits for approval, runs one at a time and has a rollback. Keep a second session open while you change SSH or the firewall.

1. **Provider gateway on loopback.** Nothing to change: the gateway binds to 127.0.0.1 only. Find any other wider listener with `ss -ltnp` or `lsof -nP -iTCP -sTCP:LISTEN` and stop it after approval. Rollback: restart it with its previous command.
2. **Close a public port (Linux).** Check first that the port is not your access path. Change: `sudo ufw deny <port>/tcp`. Rollback: `sudo ufw delete deny <port>/tcp`. Windows: same goal in Windows Defender Firewall.
3. **Remote access.** OMC offers no remote gateway. Do not expose the gateway through a tunnel or reverse proxy. Rollback: remove the tunnel or proxy rule you added.
4. **Automatic security updates.** Debian: `sudo apt install unattended-upgrades`, then `sudo dpkg-reconfigure -plow unattended-upgrades`. Rollback: run the same command and answer No. macOS: System Settings, General, Software Update; roll back by turning the option off.
5. **Disk encryption.** Use the OS tool (LUKS, FileVault or BitLocker). It cannot be reverted in place. Rollback: none in place; restore from a verified backup (item 6).
6. **Verify backups.** Restore one file with your backup tool into an empty temporary directory and compare it with `cmp`. Rollback: `rm -rf <temporary directory>`.
7. **Key-only SSH login.** Confirm a key login works first. Keep a copy: `sudo cp /etc/ssh/sshd_config /etc/ssh/sshd_config.bak`. Set `PasswordAuthentication no`, test with `sudo sshd -t`, then `sudo systemctl reload ssh`. Rollback: `sudo cp /etc/ssh/sshd_config.bak /etc/ssh/sshd_config && sudo sshd -t && sudo systemctl reload ssh`.

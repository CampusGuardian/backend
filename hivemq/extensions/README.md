# HiveMQ extensions

The Expo demo broker intentionally uses the default HiveMQ Community Edition anonymous listener. The Expo Dockerfile does not install File RBAC and does not configure TLS. No certificate, username or password is needed for the local demo broker.

Do not use this broker configuration on a campus/public network. For a scaled deployment, restore TLS, per-Master credentials and topic ACLs as a separate production configuration.

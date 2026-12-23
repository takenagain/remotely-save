# How To Configure S3 CORS Rules

This fork needs Obsidian 1.11.4 or newer. It sends its requests through Obsidian, so you do not need to configure CORS on the bucket. The rules below are kept for reference, for old versions of Obsidian (desktop < 0.13.25, mobile < 1.1.1).

Thanks to [@NAL100 in the Discussion](https://github.com/fyears/remotely-save/discussions/28).

Please try this config:

```json
[
  {
    "AllowedHeaders": ["*"],
    "AllowedMethods": ["GET", "PUT", "POST", "DELETE", "HEAD"],
    "AllowedOrigins": [
      "app://obsidian.md",
      "capacitor://localhost",
      "http://localhost"
    ],
    "ExposeHeaders": [
      "Content-Length",
      "Content-Type",
      "Connection",
      "Date",
      "ETag",
      "Server",
      "x-amz-delete-marker",
      "x-amz-id-2",
      "x-amz-request-id",
      "x-amz-version-id"
    ]
  }
]
```

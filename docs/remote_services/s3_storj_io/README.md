# Storj

## Links

<https://www.storj.io/>

## Steps

1. Register an account. Login.
2. Create a bucket.
3. Create S3 Credentials in Access Management. Allow all permissions for the bucket. Remember the access key and secret key and the end point. The end point is likely to be [`https://gateway.storjshare.io`](https://docs.storj.io/dcs/api/s3/s3-compatible-gateway).
   ![](./storj_create_s3_cred_1.png)
   ![](./storj_create_s3_cred_2.png)
4. In the Remotely Save settings, in the **S3 connection** section, set **Endpoint** to the end point from step 3, **Region** to [`global`](https://docs.storj.io/dcs/api/s3/s3-compatibility) (filled in from the end point), and **Bucket name** to your bucket. Click **Add S3 key…** in the **S3 key** row, and set **Key ID** and **Secret access key** to the access key and secret key from step 3. Keep the suggested **Name**, or enter your own (lowercase letters, digits and dashes). Click **Save**.
5. Click the **Check connectivity** icon (a plug) in the title row at the top of the settings tab, and **Save changes** next to it.
6. Sync!

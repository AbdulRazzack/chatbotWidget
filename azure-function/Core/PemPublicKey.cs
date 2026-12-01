using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;

namespace VettingChat.TokenFunction.Core;

/// <summary>
/// Loads the portal's public key from PEM text: an RSA or EC public key ("BEGIN PUBLIC KEY",
/// "BEGIN RSA PUBLIC KEY") or a certificate ("BEGIN CERTIFICATE"). App settings are single-line,
/// so literal "\n" sequences are turned back into line breaks.
/// </summary>
public static class PemPublicKey
{
    /// <returns>An <see cref="RSA"/>, <see cref="ECDsa"/> or <see cref="X509Certificate2"/>, or null if unreadable.</returns>
    public static object? TryLoad(string pem)
    {
        pem = pem.Replace("\\n", "\n").Trim();
        if (pem.Contains("PRIVATE KEY", StringComparison.Ordinal)) return null; // never accept a private key here

        try
        {
            if (pem.Contains("BEGIN CERTIFICATE", StringComparison.Ordinal))
                return X509Certificate2.CreateFromPem(pem);
        }
        catch (CryptographicException)
        {
            return null;
        }

        var rsa = RSA.Create();
        try
        {
            rsa.ImportFromPem(pem);
            return rsa;
        }
        catch (Exception e) when (e is CryptographicException or ArgumentException)
        {
            rsa.Dispose();
        }

        var ecdsa = ECDsa.Create();
        try
        {
            ecdsa.ImportFromPem(pem);
            return ecdsa;
        }
        catch (Exception e) when (e is CryptographicException or ArgumentException)
        {
            ecdsa.Dispose();
            return null;
        }
    }
}

package dev.pocketnexus.omarchy;

import static org.junit.Assert.assertEquals;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import android.net.wifi.SupplicantState;
import android.net.wifi.WifiInfo;
import android.net.wifi.WifiManager;
import org.junit.Test;

@SuppressWarnings("deprecation")
public class WifiTest {
    private final WifiManager wifi = mock(WifiManager.class);

    private static WifiInfo connection(int rssi) {
        WifiInfo info = mock(WifiInfo.class);
        when(info.getRssi()).thenReturn(rssi);
        when(info.getSupplicantState()).thenReturn(SupplicantState.COMPLETED);
        return info;
    }

    @Test public void missingTransportFollowsTheConnection() {
        WifiInfo current = connection(-39);
        when(wifi.getConnectionInfo()).thenReturn(current);
        assertEquals(100, Wifi.connectionSignal(null, wifi));
        when(current.getRssi()).thenReturn(-75);
        assertEquals(50, Wifi.connectionSignal(null, wifi));
        when(current.getSupplicantState()).thenReturn(SupplicantState.DISCONNECTED);
        assertEquals(-1, Wifi.connectionSignal(null, wifi));
    }

    @Test public void validTransportKeepsEvenAWeakSignal() {
        assertEquals(50, Wifi.connectionSignal(connection(-75), wifi));
        assertEquals(0, Wifi.connectionSignal(connection(-101), wifi));
        verifyNoInteractions(wifi);
    }

    @Test public void connectedRowPrefersLiveRssiToTheStrongestScan() {
        assertEquals(-75, Wifi.connectedRssi(connection(-75), -39));
        assertEquals(-60, Wifi.connectedRssi(connection(-127), -60));
    }

    @Test public void unknownRssiFallsBackWithoutInventingAReading() {
        WifiInfo valid = connection(-60);
        WifiInfo unknown = connection(-127);
        when(wifi.getConnectionInfo()).thenReturn(valid, unknown, null);
        assertEquals(80, Wifi.connectionSignal(connection(-127), wifi));
        assertEquals(-1, Wifi.connectionSignal(null, wifi));
        assertEquals(-1, Wifi.connectionSignal(null, wifi));
    }

    @Test public void deniedConnectionInfoLeavesSignalUnavailable() {
        when(wifi.getConnectionInfo()).thenThrow(new SecurityException());
        assertEquals(-1, Wifi.connectionSignal(null, wifi));
    }
}
